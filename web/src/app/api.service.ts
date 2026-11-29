import { Injectable } from '@angular/core';

export type ColType = 'text' | 'category' | 'int' | 'float' | 'date' | 'bool';

export interface ColumnSpec {
  field: string;
  header: string;
  type: ColType;
  base: string;
  values?: string[];
}

export interface SchemaResponse {
  columns: ColumnSpec[];
  rowCount: number;
  targetRows: number;
  db: string;
  serverMs: number;
}

export interface RowsResponse {
  rows: Record<string, unknown>[];
  lastRow: number;
  queryMs: number;
  countMs: number;
  serverMs: number;
}

export interface UpdateResponse {
  rows: number;
  cells: number;
  invalid: number;
  coerceMs: number;
  writeMs: number;
  serverMs: number;
  values?: unknown[][];
}

export interface Timed<T> {
  data: T;
  /** Gesamtdauer im Browser (Request + Netzwerk + JSON-Parse) */
  totalMs: number;
  /** Grösse des Request-Bodys in Bytes */
  requestBytes: number;
}

/** Relativ zur Seite, damit die App unter /<name>/ funktioniert. */
const API = 'cgi-bin/api.py';

@Injectable({ providedIn: 'root' })
export class ApiService {
  async call<T>(action: string, body?: unknown, signal?: AbortSignal): Promise<Timed<T>> {
    const t0 = performance.now();
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const res = await fetch(`${API}?action=${action}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: payload === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: payload,
      signal,
    });
    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${res.status}: keine JSON-Antwort (${text.slice(0, 200)})`);
    }
    if (!res.ok || data.error) {
      throw new Error(data.error ?? `HTTP ${res.status}`);
    }
    return { data: data as T, totalMs: performance.now() - t0, requestBytes: payload?.length ?? 0 };
  }

  schema() {
    return this.call<SchemaResponse>('schema');
  }

  seed(from: number, count: number) {
    return this.call<{ from: number; to: number; rowCount: number; done: boolean; serverMs: number }>('seed', {
      from,
      count,
    });
  }

  rows(request: unknown) {
    return this.call<RowsResponse>('rows', request);
  }

  resolve(startIndex: number, count: number, sortModel: unknown, filterModel: unknown) {
    return this.call<{ ids: number[]; queryMs: number; serverMs: number }>('resolve', {
      startIndex,
      count,
      sortModel,
      filterModel,
    });
  }

  update(ids: number[], fields: string[], data: unknown[][]) {
    return this.call<UpdateResponse>('update', { ids, fields, data });
  }

  reset() {
    return this.call<{ ok: boolean }>('reset', {});
  }
}
