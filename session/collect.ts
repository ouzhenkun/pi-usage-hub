import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface TokenStats {
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface SessionUsageTotals {
  sessions: number;
  messages: number;
  cost: number;
  tokens: TokenStats;
}

export interface ModelSessionUsage extends SessionUsageTotals {
  model: string;
}

export interface ProviderSessionUsage extends SessionUsageTotals {
  provider: string;
  models: ModelSessionUsage[];
}

export interface SessionUsagePeriod {
  totals: SessionUsageTotals;
  providers: ProviderSessionUsage[];
}

export interface SessionUsageSummary {
  today: SessionUsagePeriod;
  thisWeek: SessionUsagePeriod;
  thisMonth: SessionUsagePeriod;
  allTime: SessionUsagePeriod;
}

interface MutableStats {
  sessions: Set<string>;
  messages: number;
  cost: number;
  tokens: TokenStats;
}

interface MutableProvider extends MutableStats {
  models: Map<string, MutableStats>;
}

interface MutablePeriod {
  totals: MutableStats;
  providers: Map<string, MutableProvider>;
}

interface SessionMessage {
  provider: string;
  model: string;
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  timestamp: number;
}

type PeriodName = keyof SessionUsageSummary;

function getSessionsDir(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(agentDir, "sessions");
}

interface SessionFile {
  path: string;
  size: number;
  mtimeMs: number;
}

async function collectSessionFiles(dir: string, files: SessionFile[]): Promise<void> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await collectSessionFiles(entryPath, files);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const info = await stat(entryPath);
          files.push({ path: entryPath, size: info.size, mtimeMs: info.mtimeMs });
        } catch {
          // The file can vanish between readdir and stat.
        }
      }
    }
  } catch {
    // Ignore unreadable session directories.
  }
}

function emptyTokens(): TokenStats {
  return { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function emptyStats(): MutableStats {
  return { sessions: new Set(), messages: 0, cost: 0, tokens: emptyTokens() };
}

function emptyProvider(): MutableProvider {
  return { sessions: new Set(), messages: 0, cost: 0, tokens: emptyTokens(), models: new Map() };
}

function emptyPeriod(): MutablePeriod {
  return { totals: emptyStats(), providers: new Map() };
}

function addStats(stats: MutableStats, sessionId: string, message: SessionMessage): void {
  stats.sessions.add(sessionId);
  stats.messages++;
  stats.cost += message.cost;
  stats.tokens.total += message.input + message.output + message.cacheWrite;
  stats.tokens.input += message.input;
  stats.tokens.output += message.output;
  stats.tokens.cacheRead += message.cacheRead;
  stats.tokens.cacheWrite += message.cacheWrite;
}

function periodsFor(timestamp: number, todayMs: number, weekStartMs: number, monthStartMs: number): PeriodName[] {
  const periods: PeriodName[] = ["allTime"];
  if (timestamp >= todayMs) periods.push("today");
  if (timestamp >= weekStartMs) periods.push("thisWeek");
  if (timestamp >= monthStartMs) periods.push("thisMonth");
  return periods;
}

async function parseSessionFile(filePath: string): Promise<{ sessionId: string; messages: SessionMessage[] } | null> {
  try {
    const content = await readFile(filePath, "utf8");

    let sessionId = "";
    const messages: SessionMessage[] = [];
    const lines = content.trim().split("\n");

    for (let i = 0; i < lines.length; i++) {
      // 大文件也要让出事件循环，否则扫描期间按键和渲染都会卡
      if (i % 500 === 0) await new Promise<void>(resolve => setImmediate(resolve));

      const line = lines[i]?.trim();
      if (!line) continue;

      try {
        const entry = JSON.parse(line);
        if (entry.type === "session") {
          sessionId = entry.id || sessionId;
          continue;
        }

        const msg = entry.type === "message" ? entry.message : null;
        if (msg?.role !== "assistant" || !msg.usage || !msg.provider) continue;

        const input = msg.usage.input || 0;
        const output = msg.usage.output || 0;
        const cacheRead = msg.usage.cacheRead || 0;
        const cacheWrite = msg.usage.cacheWrite || 0;
        const fallbackTs = entry.timestamp ? new Date(entry.timestamp).getTime() : 0;
        const timestamp = msg.timestamp || (Number.isNaN(fallbackTs) ? 0 : fallbackTs);
        messages.push({
          provider: msg.provider,
          model: msg.model || "unknown",
          cost: msg.usage.cost?.total || 0,
          input,
          output,
          cacheRead,
          cacheWrite,
          timestamp,
        });
      } catch {
        // Skip malformed entries.
      }
    }

    return sessionId ? { sessionId, messages } : null;
  } catch {
    return null;
  }
}

function finalizeStats(stats: MutableStats): SessionUsageTotals {
  return {
    sessions: stats.sessions.size,
    messages: stats.messages,
    cost: stats.cost,
    tokens: stats.tokens,
  };
}

function finalizePeriod(period: MutablePeriod): SessionUsagePeriod {
  const providers = Array.from(period.providers.entries())
    .map(([provider, stats]) => ({
      provider,
      ...finalizeStats(stats),
      models: Array.from(stats.models.entries())
        .map(([model, m]) => ({ model, ...finalizeStats(m) }))
        .sort((a, b) => b.cost - a.cost || b.tokens.total - a.tokens.total),
    }))
    .sort((a, b) => b.cost - a.cost || b.tokens.total - a.tokens.total);

  return {
    totals: finalizeStats(period.totals),
    providers,
  };
}

function periodBoundaries() {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  const startOfWeek = new Date();
  const dayOfWeek = startOfWeek.getDay();
  startOfWeek.setDate(startOfWeek.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1));
  startOfWeek.setHours(0, 0, 0, 0);

  const startOfMonth = new Date();
  startOfMonth.setDate(1);
  startOfMonth.setHours(0, 0, 0, 0);

  return {
    todayMs: startOfToday.getTime(),
    weekStartMs: startOfWeek.getTime(),
    monthStartMs: startOfMonth.getTime(),
  };
}

function emptyPeriods(): Record<PeriodName, MutablePeriod> {
  return {
    today: emptyPeriod(),
    thisWeek: emptyPeriod(),
    thisMonth: emptyPeriod(),
    allTime: emptyPeriod(),
  };
}

function accumulateMessages(
  periods: Record<PeriodName, MutablePeriod>,
  sessionId: string,
  messages: SessionMessage[],
  seenHashes: Set<string>,
  boundaries: { todayMs: number; weekStartMs: number; monthStartMs: number },
): void {
  for (const message of messages) {
    const hash = `${message.timestamp}:${message.input + message.output + message.cacheRead + message.cacheWrite}`;
    if (seenHashes.has(hash)) continue;
    seenHashes.add(hash);

    for (const periodName of periodsFor(message.timestamp, boundaries.todayMs, boundaries.weekStartMs, boundaries.monthStartMs)) {
      const period = periods[periodName]!;
      let provider = period.providers.get(message.provider);
      if (!provider) {
        provider = emptyProvider();
        period.providers.set(message.provider, provider);
      }
      let model = provider.models.get(message.model);
      if (!model) {
        model = emptyStats();
        provider.models.set(message.model, model);
      }
      addStats(model, sessionId, message);
      addStats(provider, sessionId, message);
      addStats(period.totals, sessionId, message);
    }
  }
}

function finalizeAll(periods: Record<PeriodName, MutablePeriod>): SessionUsageSummary {
  return {
    today: finalizePeriod(periods.today),
    thisWeek: finalizePeriod(periods.thisWeek),
    thisMonth: finalizePeriod(periods.thisMonth),
    allTime: finalizePeriod(periods.allTime),
  };
}

export interface SessionUsageProgress {
  scanned: number;
  total: number;
  running: boolean;
}

interface CachedFile {
  size: number;
  mtimeMs: number;
  sessionId: string;
  messages: SessionMessage[];
}

const EMIT_INTERVAL_MS = 120;
const EMIT_EVERY_FILES = 25;

/**
 * 渐进式扫描器：逐文件累加，约每 120ms 推一次快照，面板不必等全量扫完才出结果。
 * 进程内单例，关掉面板不丢结果；再次打开只补扫 size/mtime 变过的文件。
 */
export class SessionUsageScanner {
  private cache = new Map<string, CachedFile>();
  private summary: SessionUsageSummary | null = null;
  private error = "";
  private progress: SessionUsageProgress = { scanned: 0, total: 0, running: false };
  private listeners = new Set<() => void>();
  private run: Promise<void> | null = null;
  private generation = 0;

  getSummary(): SessionUsageSummary | null {
    return this.summary;
  }

  getError(): string {
    return this.error;
  }

  getProgress(): SessionUsageProgress {
    return this.progress;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 首次打开面板才开始扫；已有结果时做一次只补差异的刷新 */
  ensureStarted(): Promise<void> {
    if (this.run) return this.run;
    return this.start(this.summary ? "refresh" : "full");
  }

  /** 丢弃缓存从头扫（面板里按 r） */
  rescan(): Promise<void> {
    this.cache.clear();
    this.summary = null;
    this.error = "";
    return this.start("full");
  }

  private start(mode: "full" | "refresh"): Promise<void> {
    const generation = ++this.generation;
    const run = this.execute(generation, mode).finally(() => {
      if (generation === this.generation) this.run = null;
    });
    this.run = run;
    return run;
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private async execute(generation: number, mode: "full" | "refresh"): Promise<void> {
    const boundaries = periodBoundaries();
    const files: SessionFile[] = [];
    try {
      await collectSessionFiles(getSessionsDir(), files);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.progress = { ...this.progress, running: false };
      this.emit();
      return;
    }
    if (generation !== this.generation) return;

    // 新文件先扫：当前会话的 today/week 先准，allTime 随后补齐
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const periods = emptyPeriods();
    const seenHashes = new Set<string>();
    const live = new Set<string>();
    this.progress = { scanned: 0, total: files.length, running: true };
    this.emit();

    let lastEmit = Date.now();
    for (const file of files) {
      if (generation !== this.generation) return;
      live.add(file.path);

      let cached = this.cache.get(file.path);
      if (!cached || cached.size !== file.size || cached.mtimeMs !== file.mtimeMs) {
        const parsed = await parseSessionFile(file.path);
        if (generation !== this.generation) return;
        cached = {
          size: file.size,
          mtimeMs: file.mtimeMs,
          sessionId: parsed?.sessionId ?? "",
          messages: parsed?.messages ?? [],
        };
        this.cache.set(file.path, cached);
      }

      if (cached.sessionId) accumulateMessages(periods, cached.sessionId, cached.messages, seenHashes, boundaries);

      this.progress = { scanned: this.progress.scanned + 1, total: this.progress.total, running: true };
      if (this.progress.scanned % EMIT_EVERY_FILES === 0 || Date.now() - lastEmit >= EMIT_INTERVAL_MS) {
        this.summary = finalizeAll(periods);
        this.emit();
        lastEmit = Date.now();
      }
    }

    if (generation !== this.generation) return;
    if (mode === "full") {
      for (const path of this.cache.keys()) {
        if (!live.has(path)) this.cache.delete(path);
      }
    }

    this.summary = finalizeAll(periods);
    this.progress = { ...this.progress, running: false };
    this.emit();
  }
}

/** 进程级共享：面板反复打开都复用同一份扫描结果 */
export const sessionUsageScanner = new SessionUsageScanner();

export async function collectSessionUsage(): Promise<SessionUsageSummary> {
  const scanner = new SessionUsageScanner();
  await scanner.ensureStarted();
  return scanner.getSummary()!;
}
