import { Component, computed, inject, OnDestroy, OnInit, signal } from '@angular/core';
import { DecimalPipe, NgTemplateOutlet } from '@angular/common';
import { AgGridAngular } from 'ag-grid-angular';
import {
  AllCommunityModule,
  CellValueChangedEvent,
  ColDef,
  Column,
  GridApi,
  GridOptions,
  GridReadyEvent,
  IRowNode,
  IServerSideDatasource,
  ModuleRegistry,
  themeQuartz,
} from 'ag-grid-community';
import {
  CellSelectionModule,
  ClipboardModule,
  ColumnMenuModule,
  ContextMenuModule,
  LicenseManager,
  ServerSideRowModelApiModule,
  ServerSideRowModelModule,
} from 'ag-grid-enterprise';
import { ApiService, ColumnSpec } from './api.service';
import { LogEntry, Series } from './metrics';
import { generateExcelTsv, parseTsv } from './tsv';

ModuleRegistry.registerModules([
  AllCommunityModule,
  ServerSideRowModelModule,
  ServerSideRowModelApiModule,
  CellSelectionModule,
  ClipboardModule,
  ColumnMenuModule,
  ContextMenuModule,
]);

const APP_NAME = 'ag-grid-perf';
const LICENSE_STORAGE = 'ag-grid-perf.license';
const SEED_CHUNK = 25_000;
const PASTE_CHUNK_ROWS = 2_500;
const LOCAL_PASTE_MAX_ROWS = 2_000;

try {
  const key = localStorage.getItem(LICENSE_STORAGE);
  if (key) LicenseManager.setLicenseKey(key);
} catch {
  /* localStorage nicht verfuegbar */
}

interface PasteResult {
  source: string;
  rows: number;
  cols: number;
  cells: number;
  invalid: number;
  bytes: number;
  parseMs: number;
  resolveMs: number;
  uploadMs: number;
  serverMs: number;
  refreshMs: number;
  totalMs: number;
  mode: 'lokal' | 'server';
}

const nf0 = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 0 });
const nf2 = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function fmtDate(v: unknown): string {
  if (typeof v !== 'string' || v.length < 10) return v == null ? '' : String(v);
  return `${v.slice(8, 10)}.${v.slice(5, 7)}.${v.slice(0, 4)}`;
}

const nextFrame = () => new Promise<number>((r) => requestAnimationFrame(r));

@Component({
  selector: 'app-root',
  imports: [AgGridAngular, DecimalPipe, NgTemplateOutlet],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App implements OnInit, OnDestroy {
  private readonly api = inject(ApiService);
  private gridApi?: GridApi;
  private fpsHandle = 0;
  private applyingProgrammatic = false;
  /** Zellen, deren cellValueChanged-Event vom Edit-Test selbst ausgeloest wird (kein Doppel-Save). */
  private readonly skipSave = new Set<string>();

  // ---------------------------------------------------------------- state
  readonly columns = signal<ColumnSpec[]>([]);
  readonly rowCount = signal(0);
  readonly targetRows = signal(300_000);
  readonly loadError = signal<string | null>(null);
  readonly seeding = signal<{ done: number; total: number; ms: number } | null>(null);
  readonly gridAlive = signal(false);
  readonly gridOptions = signal<GridOptions | null>(null);
  readonly footer = signal('');

  // Einstellungen (wirken beim Neuaufbau des Grids)
  readonly blockSize = signal(100);
  readonly maxBlocks = signal(50);
  readonly debounceMs = signal(50);
  readonly maxConcurrent = signal(2);
  readonly rowBuffer = signal(10);
  readonly licenseKey = signal('');

  // Live-Metriken
  readonly fps = signal(0);
  readonly pending = signal(0);
  readonly displayedRows = signal(0);
  readonly blockLoad = new Series();
  readonly blockServer = new Series();
  readonly editRoundtrip = new Series();
  readonly editServer = new Series();
  readonly jump = new Series();
  readonly lastPaste = signal<PasteResult | null>(null);
  readonly pasteHistory = signal<PasteResult[]>([]);
  readonly pasteProgress = signal<{ phase: string; done: number; total: number } | null>(null);
  readonly testRunning = signal<string | null>(null);
  readonly scrollResult = signal<{ seconds: number; frames: number; avgFps: number; minFps: number; longFrames: number; blocks: number } | null>(null);
  readonly logs = signal<LogEntry[]>([]);

  // Paste-Generator
  readonly genRows = signal(10_000);
  readonly genCols = signal(60);
  readonly editTestCount = signal(100);
  readonly jumpTestCount = signal(20);
  readonly scrollSeconds = signal(10);

  readonly seedPercent = computed(() => {
    const s = this.seeding();
    return s ? Math.round((100 * s.done) / s.total) : 0;
  });
  readonly needsSeed = computed(() => this.rowCount() < this.targetRows());

  readonly theme = themeQuartz.withParams({
    fontSize: 12,
    headerFontSize: 12,
    spacing: 5,
    wrapperBorderRadius: 0,
  });

  // ---------------------------------------------------------------- lifecycle
  async ngOnInit() {
    try {
      this.licenseKey.set(localStorage.getItem(LICENSE_STORAGE) ?? '');
    } catch {
      /* ignore */
    }
    this.startFpsMeter();
    this.loadDeployInfo();
    try {
      const s = await this.api.schema();
      this.columns.set(s.data.columns);
      this.rowCount.set(s.data.rowCount);
      this.targetRows.set(s.data.targetRows);
      this.log('INFO', `Schema geladen: ${s.data.columns.length} Spalten, ${s.data.rowCount.toLocaleString('de-DE')} Zeilen (${s.totalMs.toFixed(0)} ms)`);
      if (s.data.rowCount > 0) this.buildGrid();
    } catch (e) {
      this.loadError.set(String(e));
      this.log('ERROR', `Backend nicht erreichbar: ${e}`);
    }
  }

  ngOnDestroy() {
    cancelAnimationFrame(this.fpsHandle);
  }

  // ---------------------------------------------------------------- logging
  log(level: LogEntry['level'], msg: string) {
    const ts = new Date().toLocaleTimeString('de-DE');
    this.logs.update((l) => [{ ts, level, msg }, ...l].slice(0, 300));
    const line = `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] [${APP_NAME}] [${level}] ${msg}`;
    if (level === 'ERROR') console.error(line);
    else if (level === 'WARN') console.warn(line);
    else console.log(line);
  }

  private loadDeployInfo() {
    fetch(`/_manager/cgi-bin/app_status.py?name=${APP_NAME}`)
      .then((r) => r.json())
      .then((s) => {
        if (s.commit_date) {
          const d = new Date(s.commit_date).toLocaleString('de-DE');
          this.footer.set(`Deploy: ${d} – "${s.commit_message}"`);
        }
      })
      .catch(() => {
        /* lokal nicht vorhanden */
      });
  }

  private startFpsMeter() {
    let frames = 0;
    let last = performance.now();
    const tick = (t: number) => {
      frames++;
      if (t - last >= 1000) {
        this.fps.set(Math.round((frames * 1000) / (t - last)));
        frames = 0;
        last = t;
      }
      this.fpsHandle = requestAnimationFrame(tick);
    };
    this.fpsHandle = requestAnimationFrame(tick);
  }

  // ---------------------------------------------------------------- seeding
  async seed(fresh: boolean) {
    if (this.seeding()) return;
    if (fresh && !confirm('Alle Daten loeschen und 300.000 Zeilen neu erzeugen?')) return;
    const total = this.targetRows();
    this.gridAlive.set(false);
    const t0 = performance.now();
    try {
      if (fresh) {
        await this.api.reset();
        this.rowCount.set(0);
      }
      let from = this.rowCount();
      this.seeding.set({ done: from, total, ms: 0 });
      while (from < total) {
        const r = await this.api.seed(from, SEED_CHUNK);
        from = r.data.to;
        this.rowCount.set(r.data.rowCount);
        this.seeding.set({ done: from, total, ms: performance.now() - t0 });
      }
      this.log('INFO', `Testdaten erzeugt: ${total.toLocaleString('de-DE')} Zeilen in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    } catch (e) {
      this.log('ERROR', `Seed fehlgeschlagen: ${e}`);
    } finally {
      this.seeding.set(null);
      this.buildGrid();
    }
  }

  // ---------------------------------------------------------------- grid
  private buildColumnDefs(): ColDef[] {
    const defs: ColDef[] = [
      {
        field: 'id',
        headerName: 'ID',
        pinned: 'left',
        width: 90,
        editable: false,
        cellDataType: 'number',
        filter: 'agNumberColumnFilter',
        valueFormatter: (p) => (p.value == null ? '' : String(p.value)),
        cellClass: 'id-cell',
      },
    ];
    for (const c of this.columns()) {
      const d: ColDef = { field: c.field, headerName: c.header, headerTooltip: `${c.field} (${c.type})` };
      switch (c.type) {
        case 'text':
          d.cellDataType = 'text';
          d.filter = 'agTextColumnFilter';
          d.width = c.base === 'Name' ? 150 : 110;
          break;
        case 'category':
          d.cellDataType = 'text';
          d.filter = 'agTextColumnFilter';
          d.cellEditor = 'agSelectCellEditor';
          d.cellEditorParams = { values: c.values ?? [] };
          d.width = 120;
          break;
        case 'int':
          d.cellDataType = 'number';
          d.filter = 'agNumberColumnFilter';
          d.cellEditorParams = { precision: 0 };
          d.valueFormatter = (p) => (p.value == null ? '' : nf0.format(p.value));
          d.type = 'rightAligned';
          d.width = 100;
          break;
        case 'float':
          d.cellDataType = 'number';
          d.filter = 'agNumberColumnFilter';
          d.cellEditorParams = { precision: 2 };
          d.valueFormatter = (p) => (p.value == null ? '' : nf2.format(p.value));
          d.type = 'rightAligned';
          d.width = 115;
          break;
        case 'date':
          d.cellDataType = 'dateString';
          d.filter = 'agDateColumnFilter';
          d.valueFormatter = (p) => fmtDate(p.value);
          d.width = 110;
          break;
        case 'bool':
          d.cellDataType = 'boolean';
          d.filter = false;
          d.width = 80;
          break;
      }
      defs.push(d);
    }
    return defs;
  }

  private createDatasource(): IServerSideDatasource {
    return {
      getRows: async (params) => {
        const req = params.request;
        this.pending.update((n) => n + 1);
        try {
          const r = await this.api.rows({
            startRow: req.startRow,
            endRow: req.endRow,
            sortModel: req.sortModel,
            filterModel: req.filterModel,
          });
          this.blockLoad.add(r.totalMs);
          this.blockServer.add(r.data.serverMs);
          params.success({ rowData: r.data.rows, rowCount: r.data.lastRow });
          this.displayedRows.set(r.data.lastRow);
        } catch (e) {
          this.log('ERROR', `Block ${req.startRow}-${req.endRow} fehlgeschlagen: ${e}`);
          params.fail();
        } finally {
          this.pending.update((n) => n - 1);
        }
      },
    };
  }

  buildGrid() {
    this.gridAlive.set(false);
    this.gridApi = undefined;
    const maxBlocks = this.maxBlocks();
    const opts: GridOptions = {
      columnDefs: this.buildColumnDefs(),
      defaultColDef: {
        editable: true,
        sortable: true,
        resizable: true,
        filterParams: { debounceMs: 500, buttons: ['reset'] },
      },
      rowModelType: 'serverSide',
      serverSideDatasource: this.createDatasource(),
      cacheBlockSize: this.blockSize(),
      maxBlocksInCache: maxBlocks > 0 ? maxBlocks : undefined,
      blockLoadDebounceMillis: this.debounceMs(),
      maxConcurrentDatasourceRequests: this.maxConcurrent(),
      serverSideInitialRowCount: this.rowCount(),
      rowBuffer: this.rowBuffer(),
      rowHeight: 28,
      headerHeight: 32,
      getRowId: (p) => String(p.data.id),
      cellSelection: true,
      suppressClipboardPaste: true, // Paste uebernimmt die App (auch fuer nicht geladene Zeilen)
      stopEditingWhenCellsLoseFocus: true,
      animateRows: false,
      onCellValueChanged: (e) => this.onCellValueChanged(e),
      onGridReady: (e: GridReadyEvent) => {
        this.gridApi = e.api;
        this.log('INFO', `Grid bereit (Block ${this.blockSize()}, max. Bloecke ${maxBlocks || '∞'}, Debounce ${this.debounceMs()} ms)`);
      },
    };
    this.gridOptions.set(opts);
    // im naechsten Tick neu einhaengen, damit das alte Grid sauber zerstoert wird
    setTimeout(() => this.gridAlive.set(true));
  }

  saveLicense() {
    try {
      const k = this.licenseKey().trim();
      if (k) localStorage.setItem(LICENSE_STORAGE, k);
      else localStorage.removeItem(LICENSE_STORAGE);
    } catch {
      /* ignore */
    }
    location.reload();
  }

  resetMetrics() {
    for (const s of [this.blockLoad, this.blockServer, this.editRoundtrip, this.editServer, this.jump]) s.reset();
    this.pasteHistory.set([]);
    this.lastPaste.set(null);
    this.scrollResult.set(null);
  }

  // ---------------------------------------------------------------- single cell edit
  private onCellValueChanged(e: CellValueChangedEvent) {
    if (this.applyingProgrammatic) return;
    const field = e.colDef.field;
    if (!field || !e.data) return;
    if (this.skipSave.delete(`${e.data.id}:${field}`)) return;
    void this.saveCell(e.node, field, e.newValue, e.oldValue);
  }

  private async saveCell(node: IRowNode, field: string, newValue: unknown, oldValue: unknown): Promise<void> {
    const id = node.data?.id;
    try {
      const r = await this.api.update([id], [field], [[newValue]]);
      this.editRoundtrip.add(r.totalMs);
      this.editServer.add(r.data.serverMs);
      const stored = r.data.values?.[0]?.[0];
      if (r.data.invalid) {
        this.log('WARN', `Zeile ${id} / ${field}: ungueltiger Wert "${newValue}" -> leer gespeichert`);
      }
      if (node.data && node.data[field] !== stored) {
        node.updateData({ ...node.data, [field]: stored });
      }
    } catch (err) {
      this.log('ERROR', `Speichern Zeile ${id} / ${field} fehlgeschlagen: ${err}`);
      if (node.data) node.updateData({ ...node.data, [field]: oldValue });
    }
  }

  // ---------------------------------------------------------------- paste
  onPaste(ev: ClipboardEvent) {
    const api = this.gridApi;
    if (!api || api.getEditingCells().length > 0) return; // im Editor normales Einfuegen
    const text = ev.clipboardData?.getData('text/plain') ?? '';
    if (!text) return;
    ev.preventDefault();
    ev.stopPropagation();
    void this.runPaste(text, 'Zwischenablage');
  }

  private sortModel() {
    return (this.gridApi?.getColumnState() ?? [])
      .filter((c) => c.sort)
      .sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0))
      .map((c) => ({ colId: c.colId, sort: c.sort }));
  }

  /** Zielbereich: Zellbereich (falls markiert) oder fokussierte Zelle. */
  private pasteTarget(): { rowIndex: number; column: Column; rangeRows: number; rangeCols: number } | null {
    const api = this.gridApi!;
    const ranges = api.getCellRanges() ?? [];
    const r = ranges[0];
    if (r?.startRow && r.endRow && r.columns.length) {
      const a = r.startRow.rowIndex;
      const b = r.endRow.rowIndex;
      const displayed = api.getAllDisplayedColumns();
      const cols = [...r.columns].sort((x, y) => displayed.indexOf(x) - displayed.indexOf(y));
      return { rowIndex: Math.min(a, b), column: cols[0], rangeRows: Math.abs(a - b) + 1, rangeCols: cols.length };
    }
    const f = api.getFocusedCell();
    if (f) return { rowIndex: f.rowIndex, column: f.column as Column, rangeRows: 1, rangeCols: 1 };
    return null;
  }

  async runPaste(text: string, source: string) {
    const api = this.gridApi;
    if (!api || this.pasteProgress()) return;
    const tStart = performance.now();
    this.pasteProgress.set({ phase: 'Parsen', done: 0, total: 1 });
    try {
      let data = parseTsv(text);
      const parseMs = performance.now() - tStart;
      if (!data.length) return;

      let target = this.pasteTarget();
      if (!target) {
        const first = api.getAllDisplayedColumns().find((c) => c.getColDef().editable);
        if (!first) return;
        target = { rowIndex: 0, column: first, rangeRows: 1, rangeCols: 1 };
      }
      const displayed = api.getAllDisplayedColumns();
      const targetCols = displayed.slice(displayed.indexOf(target.column)).filter((c) => c.getColDef().editable === true || c.getColDef().editable === undefined);
      const editableCols = targetCols.filter((c) => c.getColDef().field && c.getColDef().field !== 'id');

      // Excel-Verhalten: ein einzelner Wert wird in den ganzen markierten Bereich gefuellt
      if (data.length === 1 && data[0].length === 1 && target.rangeRows * target.rangeCols > 1) {
        const v = data[0][0];
        data = Array.from({ length: target.rangeRows }, () => new Array(target!.rangeCols).fill(v));
      }

      const width = Math.min(Math.max(...data.map((r) => r.length)), editableCols.length);
      const totalRows = api.getDisplayedRowCount();
      const nRows = Math.min(data.length, totalRows - target.rowIndex);
      if (width < Math.max(...data.map((r) => r.length))) this.log('WARN', `Paste: Spalten rechts abgeschnitten (${width} passen)`);
      if (nRows < data.length) this.log('WARN', `Paste: ${data.length - nRows} Zeilen ueber das Tabellenende hinaus verworfen`);
      if (nRows <= 0 || width <= 0) return;
      data = data.slice(0, nRows).map((r) => (r.length > width ? r.slice(0, width) : r));
      const fields = editableCols.slice(0, width).map((c) => c.getColDef().field!);

      // Ziel-IDs: lokal aus geladenen Zeilen, sonst vom Server (gleiche Sortierung/Filter)
      let ids: number[] | null = null;
      const nodes: IRowNode[] = [];
      if (nRows <= LOCAL_PASTE_MAX_ROWS) {
        ids = [];
        for (let i = 0; i < nRows; i++) {
          const n = api.getDisplayedRowAtIndex(target.rowIndex + i);
          if (!n || n.stub || !n.data) {
            ids = null;
            break;
          }
          ids.push(n.data.id);
          nodes.push(n);
        }
      }
      let resolveMs = 0;
      const mode: PasteResult['mode'] = ids ? 'lokal' : 'server';
      if (!ids) {
        this.pasteProgress.set({ phase: 'Ziel-IDs ermitteln', done: 0, total: nRows });
        const r = await this.api.resolve(target.rowIndex, nRows, this.sortModel(), api.getFilterModel());
        resolveMs = r.totalMs;
        ids = r.data.ids;
      }

      // Upload in Bloecken
      let uploadMs = 0;
      let serverMs = 0;
      let bytes = 0;
      let invalid = 0;
      let cells = 0;
      const values: unknown[][] = [];
      for (let off = 0; off < ids.length; off += PASTE_CHUNK_ROWS) {
        this.pasteProgress.set({ phase: 'Speichern', done: off, total: ids.length });
        const r = await this.api.update(ids.slice(off, off + PASTE_CHUNK_ROWS), fields, data.slice(off, off + PASTE_CHUNK_ROWS));
        uploadMs += r.totalMs;
        serverMs += r.data.serverMs;
        bytes += r.requestBytes;
        invalid += r.data.invalid;
        cells += r.data.cells;
        if (r.data.values) values.push(...r.data.values);
      }

      // Anzeige aktualisieren
      this.pasteProgress.set({ phase: 'Grid aktualisieren', done: ids.length, total: ids.length });
      const tRefresh = performance.now();
      if (mode === 'lokal' && values.length === nodes.length) {
        this.applyingProgrammatic = true;
        try {
          nodes.forEach((n, i) => {
            const upd = { ...n.data };
            fields.forEach((f, j) => {
              if (j < values[i].length) upd[f] = values[i][j];
            });
            n.updateData(upd);
          });
        } finally {
          this.applyingProgrammatic = false;
        }
        api.flashCells({ rowNodes: nodes, columns: fields });
      } else {
        await this.refreshAndWait();
      }
      await nextFrame();
      const refreshMs = performance.now() - tRefresh;

      const res: PasteResult = {
        source,
        rows: ids.length,
        cols: fields.length,
        cells,
        invalid,
        bytes,
        parseMs,
        resolveMs,
        uploadMs,
        serverMs,
        refreshMs,
        totalMs: performance.now() - tStart,
        mode,
      };
      this.lastPaste.set(res);
      this.pasteHistory.update((h) => [res, ...h].slice(0, 20));
      this.log(
        invalid ? 'WARN' : 'INFO',
        `Paste (${source}): ${res.rows.toLocaleString('de-DE')} x ${res.cols} = ${cells.toLocaleString('de-DE')} Zellen in ${res.totalMs.toFixed(0)} ms` +
          (invalid ? `, ${invalid} ungueltige Werte` : ''),
      );
    } catch (e) {
      this.log('ERROR', `Paste fehlgeschlagen: ${e}`);
    } finally {
      this.pasteProgress.set(null);
    }
  }

  private refreshAndWait(timeoutMs = 30_000): Promise<void> {
    const api = this.gridApi!;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        api.removeEventListener('storeRefreshed', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      api.addEventListener('storeRefreshed', done);
      api.refreshServerSide({ purge: false });
    });
  }

  /** Paste-Generator: TSV im Excel-Format fuer die Zielspalten erzeugen. */
  private generateTsv(): string {
    const api = this.gridApi;
    const specs = this.columns();
    let startIdx = 0;
    const t = api ? this.pasteTarget() : null;
    if (t) startIdx = Math.max(0, specs.findIndex((s) => s.field === t.column.getColDef().field));
    const cols = specs.slice(startIdx, startIdx + this.genCols());
    const tag = `P${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}`;
    return generateExcelTsv(cols, this.genRows(), tag);
  }

  async copyGeneratedToClipboard() {
    const t0 = performance.now();
    const text = this.generateTsv();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    this.log('INFO', `${this.genRows().toLocaleString('de-DE')} x ${this.genCols()} Zellen (${(text.length / 1048576).toFixed(1)} MB) in die Zwischenablage kopiert (${(performance.now() - t0).toFixed(0)} ms) – jetzt Zelle waehlen und Strg+V`);
  }

  async pasteGenerated() {
    const text = this.generateTsv();
    await this.runPaste(text, 'Generator');
  }

  // ---------------------------------------------------------------- automated tests
  private async waitRenderedLoaded(timeoutMs = 20_000): Promise<boolean> {
    const api = this.gridApi!;
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
      await nextFrame();
      const nodes = api.getRenderedNodes();
      if (nodes.length && this.pending() === 0 && nodes.every((n) => !n.stub && n.data)) return true;
    }
    return false;
  }

  async runJumpTest() {
    const api = this.gridApi;
    if (!api || this.testRunning()) return;
    this.testRunning.set('Sprung-Test');
    try {
      const total = api.getDisplayedRowCount();
      const times: number[] = [];
      for (let i = 0; i < this.jumpTestCount(); i++) {
        const idx = Math.floor(Math.random() * total);
        const t0 = performance.now();
        api.ensureIndexVisible(idx, 'middle');
        const ok = await this.waitRenderedLoaded();
        const ms = performance.now() - t0;
        if (!ok) this.log('WARN', `Sprung zu Zeile ${idx}: Timeout`);
        this.jump.add(ms);
        times.push(ms);
      }
      const avg = times.reduce((a, b) => a + b, 0) / times.length;
      this.log('INFO', `Sprung-Test: ${times.length} Spruenge, Ø ${avg.toFixed(0)} ms bis Zeilen sichtbar`);
    } finally {
      this.testRunning.set(null);
    }
  }

  async runScrollTest() {
    const api = this.gridApi;
    if (!api || this.testRunning()) return;
    const vp = document.querySelector<HTMLElement>('.grid-host .ag-grid-viewport') ?? document.querySelector<HTMLElement>('.grid-host .ag-body-viewport');
    if (!vp) return;
    this.testRunning.set('Scroll-Test');
    try {
      const blocksBefore = this.blockLoad.stats().count;
      const duration = this.scrollSeconds() * 1000;
      const frameTimes: number[] = [];
      let last = await nextFrame();
      const t0 = last;
      const speed = 60; // px pro Frame (~2 Zeilen)
      while (last - t0 < duration) {
        vp.scrollTop += speed;
        const t = await nextFrame();
        frameTimes.push(t - last);
        last = t;
      }
      const secs = (last - t0) / 1000;
      const fpsPerFrame = frameTimes.map((d) => 1000 / d);
      const res = {
        seconds: secs,
        frames: frameTimes.length,
        avgFps: frameTimes.length / secs,
        minFps: Math.min(...fpsPerFrame),
        longFrames: frameTimes.filter((d) => d > 50).length,
        blocks: this.blockLoad.stats().count - blocksBefore,
      };
      this.scrollResult.set(res);
      this.log('INFO', `Scroll-Test: Ø ${res.avgFps.toFixed(1)} FPS, ${res.longFrames} Frames > 50 ms, ${res.blocks} Bloecke geladen`);
    } finally {
      this.testRunning.set(null);
    }
  }

  async runEditTest() {
    const api = this.gridApi;
    if (!api || this.testRunning()) return;
    this.testRunning.set('Edit-Test');
    try {
      const specs = this.columns().filter((c) => c.type === 'int' || c.type === 'float' || c.type === 'text');
      const n = this.editTestCount();
      const t0 = performance.now();
      for (let i = 0; i < n; i++) {
        const nodes = api.getRenderedNodes().filter((x) => x.data && !x.stub);
        if (!nodes.length) break;
        const node = nodes[Math.floor(Math.random() * nodes.length)];
        const spec = specs[Math.floor(Math.random() * specs.length)];
        const old = node.data[spec.field];
        const val = spec.type === 'text' ? `Edit ${i + 1}` : spec.type === 'int' ? Math.floor(Math.random() * 10000) : Math.round(Math.random() * 1e7) / 100;
        const key = `${node.data.id}:${spec.field}`;
        this.skipSave.add(key);
        if (!node.setDataValue(spec.field, val)) this.skipSave.delete(key);
        await this.saveCell(node, spec.field, val, old);
      }
      this.log('INFO', `Edit-Test: ${n} Einzel-Edits nacheinander in ${(performance.now() - t0).toFixed(0)} ms`);
    } finally {
      this.testRunning.set(null);
    }
  }

  num(v: number, digits = 0) {
    return v.toLocaleString('de-DE', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  input(e: Event): number {
    return Number((e.target as HTMLInputElement).value);
  }

  text(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }
}
