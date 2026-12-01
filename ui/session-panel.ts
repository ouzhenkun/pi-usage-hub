// Session usage panel: local session-history stats with period/provider
// navigation and per-provider model breakdown. Owns all session-tab state,
// input handling, and rendering so index.ts only wires it into the overlay.

import type { Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import {
  sessionUsageScanner,
  type SessionUsageScanner,
  type ProviderSessionUsage,
  type SessionUsagePeriod,
  type SessionUsageSummary,
} from "../session/collect";
import { formatMoney, formatNumber, formatTokens, padL, padR } from "./format";

const PERIODS: { key: keyof SessionUsageSummary; label: string }[] = [
  { key: "today", label: "Today" },
  { key: "thisWeek", label: "This Week" },
  { key: "thisMonth", label: "This Month" },
  { key: "allTime", label: "All Time" },
];

const MAX_PROVIDERS = 5;

// Column widths shared by period, provider and model rows.
const nameW = 18;
const costW = 8;
const tokW = 8;
const inW = 8;
const outW = 7;
const cacheW = 8;
const msgW = 7;
const sesW = 6;

// Model rows are indented 3 extra spaces, so their name field is narrower to
// keep every numeric column aligned with the provider rows above.
// Column order: Name Sessions Msgs ↑In ↓Out Cache Tokens Cost
function cols(n: string, s: string, m: string, i: string, o: string, ca: string, t: string, c: string, nw = nameW): string {
  return `${padR(n, nw)}${padL(s, sesW)}${padL(m, msgW)}${padL(i, inW)}${padL(o, outW)}${padL(ca, cacheW)}${padL(t, tokW)}${padL(c, costW)}`;
}

function statCols(name: string, t: { sessions: number; messages: number; cost: number; tokens: { total: number; input: number; output: number; cacheRead: number; cacheWrite: number } }, nw = nameW): string {
  return cols(
    name,
    formatNumber(t.sessions),
    formatNumber(t.messages),
    formatTokens(t.tokens.input + t.tokens.cacheWrite),
    formatTokens(t.tokens.output),
    formatTokens(t.tokens.cacheRead + t.tokens.cacheWrite),
    formatTokens(t.tokens.total),
    formatMoney(t.cost),
    nw,
  );
}

export class SessionPanel {
  private periodIndex = 0;
  private providerIndex = 0;
  private expanded = new Set<string>();
  private unsubscribe: (() => void) | null = null;

  constructor(
    private requestRender: () => void,
    private scanner: SessionUsageScanner = sessionUsageScanner,
  ) {
    // 扫描器边扫边推快照，面板跟着重绘
    this.unsubscribe = this.scanner.subscribe(() => this.requestRender());
  }

  ensureLoaded(): void {
    void this.scanner.ensureStarted();
  }

  /** Overlay 关闭时调用：pi-tui 不会替组件断订阅 */
  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Handle a key. Returns true if the panel consumed it. */
  handleInput(data: string): boolean {
    // Left/right: switch period tab
    if (matchesKey(data, Key.left) || matchesKey(data, Key.right)) {
      const delta = matchesKey(data, Key.right) ? 1 : -1;
      this.periodIndex = (this.periodIndex + delta + PERIODS.length) % PERIODS.length;
      this.providerIndex = 0;
      this.expanded.clear();
      this.requestRender();
      return true;
    }

    // Up/down: navigate provider rows
    if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
      const delta = matchesKey(data, Key.up) ? -1 : 1;
      const n = this.providers().length;
      if (n > 0) this.providerIndex = (this.providerIndex + delta + n) % n;
      this.requestRender();
      return true;
    }

    // r: rebuild the cache from scratch
    if (data === "r" || data === "R") {
      void this.scanner.rescan();
      this.requestRender();
      return true;
    }

    // Space/Enter: expand selected provider
    if (matchesKey(data, Key.space) || matchesKey(data, Key.enter)) {
      const name = this.providers()[this.providerIndex]?.provider;
      if (name) {
        if (this.expanded.has(name)) this.expanded.delete(name);
        else this.expanded.add(name);
        this.requestRender();
      }
      return true;
    }

    return false;
  }

  private currentPeriod(): SessionUsagePeriod | null {
    const usage = this.scanner.getSummary();
    return usage ? usage[PERIODS[this.periodIndex]!.key] : null;
  }

  private providers(): ProviderSessionUsage[] {
    return this.currentPeriod()?.providers.slice(0, MAX_PROVIDERS) ?? [];
  }

  render(theme: Theme, contentWidth?: number): string[] {
    const th = theme;
    const usage = this.scanner.getSummary();
    const progress = this.scanner.getProgress();
    const error = this.scanner.getError();
    const scanning = progress.running;
    // 还没出第一份快照时才只显示进度；之后边扫边显示已经统计到的数字
    if (!usage) {
      if (error) return [` ${th.fg("warning", error)}`];
      const label = scanning
        ? `Scanning local session usage… ${progress.scanned}/${progress.total}`
        : "No local session usage found";
      return [` ${th.fg("muted", label)}`];
    }

    // Dynamic column widths
    const fixedCols = sesW + msgW + inW + outW + cacheW + tokW + costW; // = 52
    const dynamicNameW = contentWidth ? Math.max(15, Math.min(36, contentWidth - 3 - fixedCols)) : nameW;
    const sepWidth = contentWidth ?? 72;

    const lines: string[] = [];

    // ── Period tab bar (2nd-level, row 1) ──
    const tabParts = PERIODS.map(({ label }, i) => {
      const selected = i === this.periodIndex;
      return selected
        ? th.fg("accent", `[${label}]`)
        : th.fg("dim", ` ${label} `);
    });
    lines.push(` ${tabParts.join(th.fg("borderMuted", "│"))}`);
    lines.push(th.fg("borderMuted", " " + "─".repeat(sepWidth)));

    // ── Provider table (always MAX_PROVIDERS rows tall for fixed height) ──
    const providers = this.providers();
    lines.push(th.fg("muted", `   ${cols("Provider", "Sess", "Msgs", "↑In", "↓Out", "Cache", "Tokens", "Cost", dynamicNameW)}`));

    for (let i = 0; i < MAX_PROVIDERS; i++) {
      const p = providers[i];
      if (!p) {
        lines.push(""); // empty row to hold fixed height
        continue;
      }
      const selected = i === this.providerIndex;
      const isExpanded = this.expanded.has(p.provider);
      const prefix = selected ? (isExpanded ? " ▾ " : " ▸ ") : "   ";
      const text = `${prefix}${statCols(p.provider, p, dynamicNameW)}`;
      lines.push(selected ? th.fg("accent", text) : th.fg("dim", text));

      if (isExpanded) {
        for (const m of p.models) {
          lines.push(th.fg("dim", `   └ ${statCols(m.model, m, dynamicNameW - 2)}`));
        }
      }
    }

    // ── Period summary (single row) at bottom ──
    const period = PERIODS[this.periodIndex]!;
    const totals = usage[period.key].totals;
    lines.push("");
    lines.push(th.fg("borderMuted", " " + "─".repeat(sepWidth)));
    lines.push(th.fg("accent", `   ${statCols("Total:", totals, dynamicNameW)}`));

    lines.push("");
    lines.push(` ${th.fg("dim", scanning
      ? `Scanning… ${progress.scanned}/${progress.total} · numbers grow as history is read`
      : "←→ period · ↑↓ provider · Space expand · r rescan · Tab switch · Esc close")}`);
    return lines;
  }
}
