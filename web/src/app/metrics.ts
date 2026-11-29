import { computed, signal } from '@angular/core';

export interface Stats {
  count: number;
  last: number;
  avg: number;
  p50: number;
  p95: number;
  max: number;
}

/** Sammelt Messwerte (ms) und liefert Kennzahlen als Signal. */
export class Series {
  private readonly values = signal<number[]>([]);

  readonly stats = computed<Stats>(() => {
    const v = this.values();
    if (!v.length) return { count: 0, last: 0, avg: 0, p50: 0, p95: 0, max: 0 };
    const s = [...v].sort((a, b) => a - b);
    const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
    return {
      count: v.length,
      last: v[v.length - 1],
      avg: v.reduce((a, b) => a + b, 0) / v.length,
      p50: q(0.5),
      p95: q(0.95),
      max: s[s.length - 1],
    };
  });

  add(ms: number) {
    this.values.update((v) => (v.length >= 5000 ? [...v.slice(-4999), ms] : [...v, ms]));
  }

  reset() {
    this.values.set([]);
  }
}

export interface LogEntry {
  ts: string;
  level: 'INFO' | 'WARN' | 'ERROR';
  msg: string;
}
