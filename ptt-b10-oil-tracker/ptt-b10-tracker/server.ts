import 'dotenv/config';
import { spawn, execSync } from 'child_process';
import express from 'express';
import fs from 'fs';
import nodemailer from 'nodemailer';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SOURCE_BOARD_URL = 'http://www.pttor.com/oilprice-board.aspx';
const PTT_HISTORY_AJAX_URL = 'https://www.pttor.com/wp-admin/admin-ajax.php';
const SCHEDULE_STORE_PATH = path.join(__dirname, 'schedule-store.json');

const TUNNEL_URL_FILE = '/tmp/public-tunnel-url.txt';
const CLOUDFLARED_LOG = '/tmp/cloudflared.log';
const CLOUDFLARED_BIN = '/tmp/cloudflared';
let publicTunnelUrl: string | null = null;
let cloudflaredProcess: any = null;

function readSavedTunnelUrl(): string | null {
  try {
    if (fs.existsSync(TUNNEL_URL_FILE)) {
      const u = fs.readFileSync(TUNNEL_URL_FILE, 'utf-8').trim();
      if (u.startsWith('https://') && u.includes('.trycloudflare.com')) {
        return u;
      }
    }
  } catch {}
  return null;
}

if (process.env.RENDER_EXTERNAL_URL) {
  publicTunnelUrl = process.env.RENDER_EXTERNAL_URL;
} else if (process.env.RENDER) {
  publicTunnelUrl = 'https://oil-price-myfr.onrender.com';
} else {
  publicTunnelUrl = readSavedTunnelUrl();
}

function ensurePublicTunnel(): void {
  if (process.env.RENDER || process.env.RENDER_EXTERNAL_URL) {
    publicTunnelUrl = process.env.RENDER_EXTERNAL_URL || 'https://oil-price-myfr.onrender.com';
    return;
  }
  const existingUrl = readSavedTunnelUrl();
  let isRunning = false;
  try {
    const pgrep = execSync('pgrep -f cloudflared || true', { encoding: 'utf-8' }).trim();
    if (pgrep) isRunning = true;
  } catch {}

  if (existingUrl && isRunning) {
    publicTunnelUrl = existingUrl;
    console.log(`[Tunnel] Active Cloudflare tunnel: ${publicTunnelUrl}`);
    return;
  }

  if (!fs.existsSync(CLOUDFLARED_BIN)) {
    console.log('[Tunnel] Downloading cloudflared binary...');
    try {
      execSync(
        'curl -sL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /tmp/cloudflared && chmod +x /tmp/cloudflared',
        { stdio: 'inherit' }
      );
    } catch (e) {
      console.error('[Tunnel] Failed to download cloudflared:', e);
      return;
    }
  }

  try {
    execSync('killall cloudflared 2>/dev/null || true');
  } catch {}

  console.log('[Tunnel] Starting cloudflared tunnel on port 3000 (protocol http2)...');
  try {
    const outFd = fs.openSync(CLOUDFLARED_LOG, 'a');
    cloudflaredProcess = spawn(
      CLOUDFLARED_BIN,
      ['tunnel', '--protocol', 'http2', '--url', 'http://127.0.0.1:3000', '--no-autoupdate'],
      { stdio: ['ignore', outFd, outFd], detached: true }
    );
    try {
      fs.closeSync(outFd);
    } catch {}
    cloudflaredProcess.unref();

    let attempts = 0;
    const interval = setInterval(() => {
      attempts++;
      try {
        if (fs.existsSync(CLOUDFLARED_LOG)) {
          const content = fs.readFileSync(CLOUDFLARED_LOG, 'utf-8');
          const matches = content.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/g);
          if (matches && matches.length > 0) {
            const latestUrl = matches[matches.length - 1];
            publicTunnelUrl = latestUrl;
            fs.writeFileSync(TUNNEL_URL_FILE, latestUrl, 'utf-8');
            console.log(`[Tunnel] Established public HTTPS URL: ${publicTunnelUrl}`);
            broadcastSharedState();
            clearInterval(interval);
            return;
          }
        }
      } catch (err) {
        console.error('[Tunnel] Error reading log:', err);
      }
      if (attempts > 30) {
        clearInterval(interval);
        console.warn('[Tunnel] Timed out waiting for tunnel URL');
      }
    }, 1000);
  } catch (err) {
    console.error('[Tunnel] Failed to start cloudflared:', err);
  }
}

const THAI_MONTH_ABBR: Record<string, number> = {
  'ม.ค.': 1,
  'ก.พ.': 2,
  'มี.ค.': 3,
  'เม.ย.': 4,
  'พ.ค.': 5,
  'มิ.ย.': 6,
  'ก.ค.': 7,
  'ส.ค.': 8,
  'ก.ย.': 9,
  'ต.ค.': 10,
  'พ.ย.': 11,
  'ธ.ค.': 12,
};

interface BoardFuelItem {
  name: string;
  price: number;
  logoUrl: string;
}

interface PriceChangePoint {
  isoDate: string; // YYYY-MM-DD
  priceDateRaw: string;
  price: number;
  source: 'oilprice-board.aspx' | 'pttor-history';
}

export interface DailyScheduleItem {
  day: number;
  isoDate: string;
  dateFormatted: string;
  b10Price: number;
  effectiveFrom: string;
  source: 'oilprice-board.aspx' | 'pttor-history';
  isChangeDay: boolean;
  priceDelta: number;
  isFuture: boolean;
}

export type AutoTriggerMode =
  | 'specific_dates'
  | 'specific_dates_and_change'
  | 'daily_time'
  | 'on_price_change';

export interface SentEmailLog {
  id: string;
  sentAt: string;
  isoDateBangkok: string;
  recipients: string[];
  subject: string;
  b10Price: number;
  triggerType:
    | 'manual'
    | 'auto_scheduled_date'
    | 'auto_daily'
    | 'auto_price_change'
    | 'auto_price_revision';
  channel: 'server_smtp' | 'client_gmail';
  revision?: number;
  previousPrice?: number;
  priceEffectiveAt?: string;
}

export interface PttBackupCache {
  savedAt: string;
  effectiveText: string;
  effectiveIsoDate: string;
  effectiveTime: string;
  b10Price: number;
  b10Name: string;
  b10LogoUrl: string;
  allBoardItems: BoardFuelItem[];
  priceChanges: PriceChangePoint[];
}

export interface ServerScheduleStore {
  recipients: string[];
  autoEnabled: boolean;
  triggerMode: AutoTriggerMode;
  scheduledDays: number[];
  includeEndOfMonth: boolean;
  scheduledTime: string;
  defaultEvPrice: string;
  customSubject: string;
  customOverrides: Record<string, { b10?: string; ev?: string; forceBlank?: boolean }>;
  sentLogs: SentEmailLog[];
  sentDateLocks: Record<string, SentEmailLog>;
  lastSentDateBangkok: string | null;
  pttBackupCache?: PttBackupCache;
  updatedAt?: number;
}

const NEW_DEFAULT_SUBJECT = 'อัปเดตราคาน้ำมันดีเซล B10 และ EV Price ประจำวันที่ {today}';
const LEGACY_DEFAULT_SUBJECT =
  'อัปเดตราคาน้ำมันดีเซล B10 (Fuel price B10 PTT) ประจำวันที่ {today} — {price} บาท/ลิตร';

const DEFAULT_RECIPIENTS = [
  'Chawalit.M@pttgcgroup.com',
  'Ronpol.P@pttgcgroup.com',
  'Anuwat.K@pttgcgroup.com',
  'Prasit.Su@pttgcgroup.com',
  'Sirilak.S@pttgcgroup.com',
  'sales@iclthailand.com',
  'cs@iclthailand.com',
  'acc@iclthailand.com',
  'accounting@tssklogistics.co.th',
  'thaksisi@scgjwd.com',
  'jarussem@scgjwd.com',
  'scgjwd_im-ex_chemry@scgjwd.com',
  'SCGJWD_HLRY@scgjwd.com',
  'SITANUNL@SCGJWD.COM',
  'nnt2556@gmail.com',
  'nuwongsuwit@gmail.com',
  'phupastrans111@gmail.com',
  'kornusa@phupastrans.com',
  'bbnplh@gmail.com',
  'accounting2@mapt.co.th',
  'ch.wachakul@mapt.co.th',
  'p.pramote@mapt.co.th',
  'nujaree@mapt.co.th',
  'phuangchompu@mapt.co.th',
  'acc_ar1@waruka888.com',
  'acc_ar2@waruka888.com',
  'ketsuda.p@waruka888.com',
  'patchrawat.w@waruka888.com',
];

const DEFAULT_STORE: ServerScheduleStore = {
  recipients: DEFAULT_RECIPIENTS,
  autoEnabled: true,
  triggerMode: 'specific_dates',
  scheduledDays: [10, 15, 20],
  includeEndOfMonth: true,
  scheduledTime: '08:00',
  defaultEvPrice: '9.60',
  customSubject: NEW_DEFAULT_SUBJECT,
  customOverrides: {},
  sentLogs: [],
  sentDateLocks: {},
  lastSentDateBangkok: null,
  updatedAt: 0,
};

function deduplicateAndSortSentLogs(logs: SentEmailLog[]): SentEmailLog[] {
  const byKey = new Map<string, SentEmailLog>();
  for (const log of logs) {
    if (!log || !log.isoDateBangkok) continue;
    const rev = Number(log.revision || 0);
    const key = `${log.isoDateBangkok}#rev${rev}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, log);
    } else {
      const existingRecipCount = Array.isArray(existing.recipients) ? existing.recipients.length : 0;
      const incomingRecipCount = Array.isArray(log.recipients) ? log.recipients.length : 0;
      if (incomingRecipCount > existingRecipCount) {
        byKey.set(key, log);
      }
    }
  }
  return Array.from(byKey.values())
    .sort((a, b) => {
      const dateCmp = b.isoDateBangkok.localeCompare(a.isoDateBangkok);
      if (dateCmp !== 0) return dateCmp;
      const revCmp = Number(b.revision || 0) - Number(a.revision || 0);
      if (revCmp !== 0) return revCmp;
      return String(b.sentAt || '').localeCompare(String(a.sentAt || ''));
    })
    .slice(0, 50);
}

function loadScheduleStore(): ServerScheduleStore {
  try {
    if (fs.existsSync(SCHEDULE_STORE_PATH)) {
      const raw = fs.readFileSync(SCHEDULE_STORE_PATH, 'utf-8');
      const parsed = JSON.parse(raw);
      const rawLogs: SentEmailLog[] = Array.isArray(parsed.sentLogs) ? parsed.sentLogs : [];
      const sentDateLocks: Record<string, SentEmailLog> =
        parsed.sentDateLocks && typeof parsed.sentDateLocks === 'object'
          ? { ...parsed.sentDateLocks }
          : {};

      // Automatically scan .sent_locks directory to restore any sent logs from disk
      try {
        const lockDirPath = path.join(__dirname, '.sent_locks');
        if (fs.existsSync(lockDirPath)) {
          const lockFiles = fs.readdirSync(lockDirPath);
          for (const lf of lockFiles) {
            if (lf.endsWith('.lock')) {
              try {
                const lockObj = JSON.parse(fs.readFileSync(path.join(lockDirPath, lf), 'utf-8'));
                if (lockObj && lockObj.isoDateBangkok) {
                  rawLogs.push(lockObj);
                }
              } catch {}
            }
          }
        }
      } catch {}

      const sentLogs = deduplicateAndSortSentLogs(rawLogs);

      // Backfill sentDateLocks from deduplicated sentLogs so any date already sent is locked
      for (const log of sentLogs) {
        if (log?.isoDateBangkok) {
          sentDateLocks[log.isoDateBangkok] = log;
        }
      }

      const lastSentDateBangkok =
        sentLogs.length > 0 ? sentLogs[0].isoDateBangkok : parsed.lastSentDateBangkok || null;

      const resolvedSubject =
        !parsed.customSubject || parsed.customSubject === LEGACY_DEFAULT_SUBJECT
          ? NEW_DEFAULT_SUBJECT
          : parsed.customSubject;

      const rawRecipients: string[] = Array.isArray(parsed.recipients)
        ? parsed.recipients
        : DEFAULT_RECIPIENTS;
      const seenLower = new Set<string>();
      const cleanRecipients: string[] = [];
      for (const r of rawRecipients) {
        const clean = String(r || '').trim();
        if (clean && clean.toLowerCase() !== 'paragon.lg01@gmail.com' && !seenLower.has(clean.toLowerCase())) {
          seenLower.add(clean.toLowerCase());
          cleanRecipients.push(clean);
        }
      }

      return {
        ...DEFAULT_STORE,
        ...parsed,
        customSubject: resolvedSubject,
        recipients: cleanRecipients.length > 0 ? cleanRecipients : DEFAULT_RECIPIENTS,
        scheduledDays: Array.isArray(parsed.scheduledDays)
          ? parsed.scheduledDays
          : DEFAULT_STORE.scheduledDays,
        sentLogs,
        sentDateLocks,
        lastSentDateBangkok,
        customOverrides: parsed.customOverrides || {},
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
      };
    }
  } catch (err) {
    console.error('Failed to load schedule-store.json:', err);
  }
  return { ...DEFAULT_STORE };
}

const sseClients = new Set<express.Response>();

function broadcastSharedState(): void {
  if (sseClients.size === 0) return;
  const todayIso = getThailandTodayIso();
  const sentTodayLog =
    (scheduleStore.sentDateLocks && scheduleStore.sentDateLocks[todayIso]) ||
    scheduleStore.sentLogs.find((log) => log.isoDateBangkok === todayIso) ||
    null;

  const payload = JSON.stringify({
    type: 'state:sync',
    publicTunnelUrl: publicTunnelUrl || readSavedTunnelUrl(),
    smtpConfigured: isSmtpConfigured(),
    smtpUser: process.env.SMTP_USER?.trim() || '',
    todayIsoBangkok: todayIso,
    sentToday: Boolean(sentTodayLog),
    sentTodayLog,
    connectedClients: sseClients.size,
    config: scheduleStore,
  });

  for (const client of sseClients) {
    try {
      client.write(`data: ${payload}\n\n`);
    } catch {
      sseClients.delete(client);
    }
  }
}

function getCloudStoreUrl(): string {
  return (process.env.CLOUD_STORE_URL || '').trim();
}

function getCloudStoreSecret(): string {
  return (process.env.CLOUD_STORE_SECRET || 'ptt-b10-cloud-sync-2026').trim();
}

function buildCompactCloudPayload(store: ServerScheduleStore) {
  return {
    recipients: store.recipients,
    autoEnabled: store.autoEnabled,
    triggerMode: store.triggerMode,
    scheduledDays: store.scheduledDays,
    includeEndOfMonth: store.includeEndOfMonth,
    scheduledTime: store.scheduledTime,
    defaultEvPrice: store.defaultEvPrice,
    customSubject: store.customSubject,
    customOverrides: store.customOverrides || {},
    sentLogs: deduplicateAndSortSentLogs(store.sentLogs || []).slice(0, 60),
    lastSentDateBangkok: store.lastSentDateBangkok || null,
    ...(store.pttBackupCache
      ? {
          pttBackupCache: {
            savedAt: store.pttBackupCache.savedAt,
            effectiveText: store.pttBackupCache.effectiveText,
            effectiveIsoDate: store.pttBackupCache.effectiveIsoDate,
            effectiveTime: store.pttBackupCache.effectiveTime,
            b10Price: store.pttBackupCache.b10Price,
            b10Name: store.pttBackupCache.b10Name,
            b10LogoUrl: '',
            allBoardItems: [{ name: 'Diesel', price: store.pttBackupCache.b10Price, logoUrl: '' }],
            priceChanges: (store.pttBackupCache.priceChanges || []).slice(-40),
          },
        }
      : {}),
    updatedAt: store.updatedAt || Date.now(),
  };
}

let cloudPushInFlight = false;
let cloudPushQueuedStore: ServerScheduleStore | null = null;
let lastCloudHydrateAt = 0;

async function fetchCloudStoreSnapshot(): Promise<{
  ok: boolean;
  hasData?: boolean;
  store?: Partial<ServerScheduleStore> | null;
}> {
  const url = getCloudStoreUrl();
  if (!url) return { ok: false };
  try {
    const sep = url.includes('?') ? '&' : '?';
    const fetchUrl = `${url}${sep}secret=${encodeURIComponent(getCloudStoreSecret())}`;
    const res = await fetch(fetchUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { ok: false };
    const data = (await res.json()) as {
      success?: boolean;
      hasData?: boolean;
      store?: Partial<ServerScheduleStore> | null;
    };
    if (!data?.success) return { ok: false };
    return { ok: true, hasData: data.hasData, store: data.store };
  } catch {
    return { ok: false };
  }
}

async function pushToCloudStore(store: ServerScheduleStore): Promise<void> {
  const url = getCloudStoreUrl();
  if (!url) return;

  if (cloudPushInFlight) {
    cloudPushQueuedStore = store;
    return;
  }

  cloudPushInFlight = true;
  try {
    // CRITICAL SAFETY MERGE: Always pull and union sentLogs from Cloud Store before pushing
    // so Render can NEVER accidentally erase an email log written directly by Google Apps Script!
    let storeToPush = store;
    const snap = await fetchCloudStoreSnapshot();
    if (snap.ok && snap.hasData && snap.store && Array.isArray(snap.store.sentLogs)) {
      const mergedLogs = deduplicateAndSortSentLogs([
        ...(store.sentLogs || []),
        ...snap.store.sentLogs,
      ]).slice(0, 60);
      if (mergedLogs.length !== (store.sentLogs || []).length) {
        const updatedLocks: Record<string, SentEmailLog> = { ...(scheduleStore.sentDateLocks || {}) };
        for (const l of mergedLogs) {
          if (l?.isoDateBangkok) updatedLocks[l.isoDateBangkok] = l;
        }
        storeToPush = {
          ...store,
          sentLogs: mergedLogs,
          sentDateLocks: updatedLocks,
          lastSentDateBangkok: mergedLogs[0]?.isoDateBangkok || store.lastSentDateBangkok,
        };
        scheduleStore = {
          ...scheduleStore,
          sentLogs: mergedLogs,
          sentDateLocks: updatedLocks,
          lastSentDateBangkok: mergedLogs[0]?.isoDateBangkok || scheduleStore.lastSentDateBangkok,
        };
        try {
          fs.writeFileSync(SCHEDULE_STORE_PATH, JSON.stringify(scheduleStore, null, 2), 'utf-8');
        } catch {}
      }
    }

    const res = await fetch(url, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        secret: getCloudStoreSecret(),
        store: buildCompactCloudPayload(storeToPush),
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      console.warn(`[CloudStore] Push failed with HTTP ${res.status}`);
    } else {
      const text = await res.text();
      try {
        const json = JSON.parse(text);
        if (json?.success) {
          lastCloudHydrateAt = Date.now();
          console.log('[CloudStore] Synced settings permanently to Google Apps Script');
        } else {
          console.warn('[CloudStore] Push rejected:', json?.error || text.slice(0, 120));
        }
      } catch {
        // ignore non-JSON redirect body
      }
    }
  } catch (err) {
    console.warn('[CloudStore] Push error:', err instanceof Error ? err.message : String(err));
  } finally {
    cloudPushInFlight = false;
    if (cloudPushQueuedStore) {
      const next = cloudPushQueuedStore;
      cloudPushQueuedStore = null;
      pushToCloudStore(next).catch(() => {});
    }
  }
}

let cloudHydrationPromise: Promise<void> | null = null;
let cloudHydratedOnce = false;
const CLOUD_REFRESH_TTL_MS = 2 * 60 * 1000;

async function hydrateFromCloudStore(): Promise<void> {
  const url = getCloudStoreUrl();
  if (!url) {
    cloudHydratedOnce = true;
    return;
  }

  try {
    const snap = await fetchCloudStoreSnapshot();
    if (!snap.ok) {
      return;
    }

    if (!snap.hasData || !snap.store) {
      console.log('[CloudStore] Empty cloud store detected — seeding current settings...');
      await pushToCloudStore(scheduleStore);
      return;
    }

    const cloud = snap.store;
    const isFirstBootHydration = !cloudHydratedOnce;
    const cloudUpdatedAt = typeof cloud.updatedAt === 'number' ? cloud.updatedAt : 0;
    const localUpdatedAt = scheduleStore.updatedAt || 0;
    const shouldAdoptCloudConfig = isFirstBootHydration || cloudUpdatedAt > localUpdatedAt;

    const cloudRecipients =
      shouldAdoptCloudConfig && Array.isArray(cloud.recipients)
        ? Array.from(
            new Set(
              cloud.recipients
                .map((r) => String(r || '').trim())
                .filter((r) => r && r.toLowerCase() !== 'paragon.lg01@gmail.com')
            )
          )
        : scheduleStore.recipients;

    const cloudDays =
      shouldAdoptCloudConfig && Array.isArray(cloud.scheduledDays)
        ? Array.from(
            new Set(
              cloud.scheduledDays
                .map((d) => Number(d))
                .filter((d) => Number.isInteger(d) && d >= 1 && d <= 31)
            )
          ).sort((a, b) => a - b)
        : scheduleStore.scheduledDays;

    // Always union sentLogs from Cloud Store so direct Google Apps Script sends appear on Render immediately
    const mergedLogs = deduplicateAndSortSentLogs([
      ...(Array.isArray(cloud.sentLogs) ? cloud.sentLogs : []),
      ...scheduleStore.sentLogs,
    ]).slice(0, 60);
    const mergedLocks: Record<string, SentEmailLog> = { ...(scheduleStore.sentDateLocks || {}) };
    for (const log of mergedLogs) {
      if (log?.isoDateBangkok) {
        mergedLocks[log.isoDateBangkok] = log;
      }
    }

    scheduleStore = {
      ...scheduleStore,
      recipients: cloudRecipients,
      autoEnabled:
        shouldAdoptCloudConfig && typeof cloud.autoEnabled === 'boolean'
          ? cloud.autoEnabled
          : scheduleStore.autoEnabled,
      triggerMode:
        shouldAdoptCloudConfig && typeof cloud.triggerMode === 'string'
          ? (cloud.triggerMode as AutoTriggerMode)
          : scheduleStore.triggerMode,
      scheduledDays: cloudDays,
      includeEndOfMonth:
        shouldAdoptCloudConfig && typeof cloud.includeEndOfMonth === 'boolean'
          ? cloud.includeEndOfMonth
          : scheduleStore.includeEndOfMonth,
      scheduledTime:
        shouldAdoptCloudConfig && typeof cloud.scheduledTime === 'string' && cloud.scheduledTime
          ? cloud.scheduledTime
          : scheduleStore.scheduledTime,
      defaultEvPrice:
        shouldAdoptCloudConfig && typeof cloud.defaultEvPrice === 'string' && cloud.defaultEvPrice
          ? cloud.defaultEvPrice
          : scheduleStore.defaultEvPrice,
      customSubject:
        shouldAdoptCloudConfig && typeof cloud.customSubject === 'string' && cloud.customSubject
          ? cloud.customSubject
          : scheduleStore.customSubject,
      customOverrides:
        shouldAdoptCloudConfig && cloud.customOverrides && typeof cloud.customOverrides === 'object'
          ? cloud.customOverrides
          : scheduleStore.customOverrides,
      sentLogs: mergedLogs,
      sentDateLocks: mergedLocks,
      lastSentDateBangkok:
        mergedLogs[0]?.isoDateBangkok || cloud.lastSentDateBangkok || scheduleStore.lastSentDateBangkok,
      pttBackupCache:
        cloud.pttBackupCache &&
        (!scheduleStore.pttBackupCache ||
          String(cloud.pttBackupCache.savedAt || '') >=
            String(scheduleStore.pttBackupCache.savedAt || ''))
          ? cloud.pttBackupCache
          : scheduleStore.pttBackupCache,
      updatedAt: Math.max(cloudUpdatedAt, localUpdatedAt),
    };

    saveScheduleStore(scheduleStore, { skipCloudPush: true });
    lastCloudHydrateAt = Date.now();
    if (isFirstBootHydration) {
      console.log(
        `[CloudStore] Hydrated from Google Apps Script (${scheduleStore.recipients.length} recipients, days: ${JSON.stringify(scheduleStore.scheduledDays)}, eom: ${scheduleStore.includeEndOfMonth}, logs: ${scheduleStore.sentLogs.length})`
      );
    }
  } catch (err) {
    console.warn('[CloudStore] Hydration error:', err instanceof Error ? err.message : String(err));
  } finally {
    cloudHydratedOnce = true;
  }
}

function ensureCloudHydrated(forceRefresh: boolean = false): Promise<void> {
  if (!getCloudStoreUrl()) {
    return Promise.resolve();
  }
  const isStale = Date.now() - lastCloudHydrateAt >= CLOUD_REFRESH_TTL_MS;
  if (cloudHydratedOnce && !forceRefresh && !isStale) {
    return Promise.resolve();
  }
  if (!cloudHydrationPromise) {
    cloudHydrationPromise = hydrateFromCloudStore().finally(() => {
      cloudHydrationPromise = null;
    });
  }
  return cloudHydrationPromise;
}

function saveScheduleStore(
  store: ServerScheduleStore,
  options?: { skipCloudPush?: boolean }
): void {
  try {
    fs.writeFileSync(SCHEDULE_STORE_PATH, JSON.stringify(store, null, 2), 'utf-8');
    broadcastSharedState();
    if (!options?.skipCloudPush && getCloudStoreUrl()) {
      pushToCloudStore(store).catch(() => {});
    }
  } catch (err) {
    console.error('Failed to save schedule-store.json:', err);
  }
}

let scheduleStore: ServerScheduleStore = loadScheduleStore();
// Ensure backfilled sentDateLocks are persisted locally on boot without overwriting Cloud Store before hydration
saveScheduleStore(scheduleStore, { skipCloudPush: true });

function getThailandTodayIso(): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Bangkok',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(new Date()); // YYYY-MM-DD
}

function getThailandNowTime(): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Bangkok',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date()); // HH:mm
}

function isSmtpConfigured(): boolean {
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS?.trim();
  return Boolean(
    user &&
      pass &&
      pass !== 'YOUR_16_CHARACTER_GMAIL_APP_PASSWORD' &&
      pass !== 'MY_SMTP_PASS'
  );
}

function parseThaiEffectiveDate(subheadText: string): {
  effectiveText: string;
  effectiveIsoDate: string | null;
  effectiveTime: string | null;
} {
  const cleaned = subheadText.replace(/\s+/g, ' ').trim();
  // Example: "ปรับราคาเมื่อ 9 ต.ค. 2569 05:00"
  const match = cleaned.match(/(\d{1,2})\s+([ก-๙.]+)\s+(\d{4})(?:\s+(\d{1,2}:\d{2}))?/);
  if (!match) {
    return { effectiveText: cleaned, effectiveIsoDate: null, effectiveTime: null };
  }
  const day = parseInt(match[1], 10);
  const monthAbbr = match[2];
  const buddhistYear = parseInt(match[3], 10);
  const timeStr = match[4] || '05:00';
  const month = THAI_MONTH_ABBR[monthAbbr] || 1;
  const gregorianYear = buddhistYear > 2400 ? buddhistYear - 543 : buddhistYear;

  const isoDate = `${gregorianYear}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return {
    effectiveText: cleaned,
    effectiveIsoDate: isoDate,
    effectiveTime: timeStr,
  };
}

const PTT_HISTORY_CACHE_PATH = '/tmp/ptt_b10_history_cache.json';

// Verified official PTT OR Diesel B10 change points (used ONLY as own-system backup when pttor.com is unavailable)
const VERIFIED_OFFICIAL_PTT_SEED: PriceChangePoint[] = [
  { isoDate: '2026-10-01', priceDateRaw: '2026-10-01T05:00', price: 41.44, source: 'pttor-history' },
  { isoDate: '2026-10-02', priceDateRaw: '2026-10-02T05:00', price: 42.19, source: 'pttor-history' },
  { isoDate: '2026-10-09', priceDateRaw: '2026-10-09T05:00', price: 42.94, source: 'pttor-history' },
  { isoDate: '2026-10-21', priceDateRaw: '2026-10-21T05:00', price: 43.54, source: 'pttor-history' },
  { isoDate: '2026-10-29', priceDateRaw: '2026-10-29T05:00', price: 42.54, source: 'pttor-history' },
  { isoDate: '2026-11-06', priceDateRaw: '2026-11-06T05:00', price: 41.79, source: 'pttor-history' },
  { isoDate: '2026-11-11', priceDateRaw: '2026-11-11T05:00', price: 40.79, source: 'pttor-history' },
  { isoDate: '2026-11-18', priceDateRaw: '2026-11-18T05:00', price: 39.99, source: 'pttor-history' },
  { isoDate: '2026-11-20', priceDateRaw: '2026-11-20T13:00', price: 39.94, source: 'pttor-history' },
  { isoDate: '2026-11-25', priceDateRaw: '2026-11-25T05:00', price: 39.34, source: 'pttor-history' },
];

let pttorBoardCooldownUntil = 0;

function getOwnPttBackupBoard(reasonText: string) {
  const backup = scheduleStore.pttBackupCache;
  if (backup && typeof backup.b10Price === 'number' && backup.b10Price > 10 && backup.b10Price < 200) {
    return {
      sourceUrl: SOURCE_BOARD_URL,
      fetchedAt: new Date().toISOString(),
      effectiveText: `${backup.effectiveText || `ราคาล่าสุดจาก pttor.com (${backup.effectiveIsoDate})`} — ใช้ข้อมูลสำรองของระบบขณะเว็บ pttor.com ปิดปรับปรุง`,
      effectiveIsoDate: backup.effectiveIsoDate,
      effectiveTime: backup.effectiveTime || '05:00',
      b10Price: backup.b10Price,
      b10Name: backup.b10Name || 'Diesel',
      b10LogoUrl: backup.b10LogoUrl || '',
      allBoardItems:
        Array.isArray(backup.allBoardItems) && backup.allBoardItems.length > 0
          ? backup.allBoardItems
          : [{ name: 'Diesel', price: backup.b10Price, logoUrl: '' }],
      isBackupCache: true,
      backupSavedAt: backup.savedAt,
      backupReason: reasonText,
    };
  }

  // Secondary own-system backup: latest official sentLog from our own Cloud Store (strictly PTT OR)
  const latestSent = scheduleStore.sentLogs?.[0];
  if (latestSent && typeof latestSent.b10Price === 'number' && latestSent.b10Price > 10 && latestSent.b10Price < 200) {
    return {
      sourceUrl: SOURCE_BOARD_URL,
      fetchedAt: new Date().toISOString(),
      effectiveText: `ข้อมูลสำรองของระบบ (บันทึกล่าสุดจาก pttor.com วันที่ ${latestSent.isoDateBangkok} — ขณะนี้เว็บ pttor.com ปิดปรับปรุง)`,
      effectiveIsoDate: latestSent.isoDateBangkok,
      effectiveTime: '05:00',
      b10Price: latestSent.b10Price,
      b10Name: 'Diesel',
      b10LogoUrl: '',
      allBoardItems: [{ name: 'Diesel', price: latestSent.b10Price, logoUrl: '' }],
      isBackupCache: true,
      backupSavedAt: latestSent.sentAt,
      backupReason: reasonText,
    };
  }

  // Final own-system backup: latest verified official PTT OR seed
  const lastSeed = VERIFIED_OFFICIAL_PTT_SEED[VERIFIED_OFFICIAL_PTT_SEED.length - 1];
  return {
    sourceUrl: SOURCE_BOARD_URL,
    fetchedAt: new Date().toISOString(),
    effectiveText: `ข้อมูลสำรองของระบบ (ราคาล่าสุดจาก pttor.com วันที่ ${lastSeed.isoDate} — ขณะนี้เว็บ pttor.com ปิดปรับปรุง)`,
    effectiveIsoDate: lastSeed.isoDate,
    effectiveTime: '05:00',
    b10Price: lastSeed.price,
    b10Name: 'Diesel',
    b10LogoUrl: '',
    allBoardItems: [{ name: 'Diesel', price: lastSeed.price, logoUrl: '' }],
    isBackupCache: true,
    backupSavedAt: lastSeed.priceDateRaw,
    backupReason: reasonText,
  };
}

async function scrapePttOilPriceBoard() {
  let reason = 'เว็บ pttor.com ปิดปรับปรุงชั่วคราว';
  if (Date.now() >= pttorBoardCooldownUntil) {
    try {
      const response = await fetch(SOURCE_BOARD_URL, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });

      if (!response.ok) {
        pttorBoardCooldownUntil = Date.now() + 5 * 60 * 1000;
        throw new Error(`HTTP ${response.status}`);
      }

      const html = await response.text();

      // Extract obox-subhead
      const subheadMatch = html.match(/<div\s+class=["']obox-subhead["'][^>]*>([\s\S]*?)<\/div>/i);
      const rawSubhead = subheadMatch ? subheadMatch[1].replace(/<[^>]+>/g, ' ') : '';
      const { effectiveText, effectiveIsoDate, effectiveTime } = parseThaiEffectiveDate(rawSubhead);

      // Extract each .oil-board block
      const boardRegex =
        /<div\s+class=["']oil-board["'][^>]*>[\s\S]*?<img[^>]*alt=["']([^"']+)["'][^>]*src=["']([^"']+)["'][^>]*>[\s\S]*?<div\s+class=["']oil-price["'][^>]*>([\s\S]*?)<\/div>/gi;

      const items: BoardFuelItem[] = [];
      let match: RegExpExecArray | null;
      while ((match = boardRegex.exec(html)) !== null) {
        const name = match[1].trim();
        const logoUrl = match[2].trim();
        const priceText = match[3].replace(/[^\d.]/g, '').trim();
        const price = parseFloat(priceText);
        if (!Number.isNaN(price)) {
          items.push({ name, price, logoUrl });
        }
      }

      // Standard Diesel in PTT OR oilprice-board is alt="Diesel" (Diesel B10 / High Speed Diesel)
      // Must strictly avoid Diesel B20 or Premium Diesel
      const b10Item =
        items.find((item) => {
          const lower = item.name.toLowerCase().trim();
          return (
            lower === 'diesel' ||
            lower === 'ดีเซล' ||
            lower === 'diesel b10' ||
            lower === 'ดีเซล b10' ||
            lower === 'ultraforce diesel'
          );
        }) ||
        items.find((item) => {
          const lower = item.name.toLowerCase().trim();
          return lower.includes('b10');
        }) ||
        items.find((item) => {
          const lower = item.name.toLowerCase().trim();
          return (
            lower.includes('diesel') &&
            !lower.includes('b20') &&
            !lower.includes('premium') &&
            !lower.includes('super')
          );
        });

      if (!b10Item) {
        pttorBoardCooldownUntil = Date.now() + 5 * 60 * 1000;
        throw new Error('Maintenance page returned');
      }

      pttorBoardCooldownUntil = 0;
      return {
        sourceUrl: SOURCE_BOARD_URL,
        fetchedAt: new Date().toISOString(),
        effectiveText,
        effectiveIsoDate,
        effectiveTime,
        b10Price: b10Item.price,
        b10Name: b10Item.name,
        b10LogoUrl: b10Item.logoUrl,
        allBoardItems: items,
        isBackupCache: false,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      reason = `เว็บ pttor.com ปิดปรับปรุง (${msg})`;
      console.log(
        `[PTT Board] pttor.com unavailable (${msg}); serving own saved PTT OR backup cache.`
      );
    }
  }

  // Strictly use our OWN backed-up PTT OR snapshot (never third-party fuel sites)
  return getOwnPttBackupBoard(reason);
}

async function fetchPttHistoricalDieselChanges(gregorianYear: number): Promise<PriceChangePoint[]> {
  const buddhistYears = [gregorianYear + 543, gregorianYear + 542];
  const points: PriceChangePoint[] = [];

  if (Date.now() >= pttorBoardCooldownUntil) {
    for (const beYear of buddhistYears) {
      try {
        const res = await fetch(PTT_HISTORY_AJAX_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Referer: SOURCE_BOARD_URL,
          },
          body: new URLSearchParams({
            action: 'fetch_oil_prices',
            province: 'กรุงเทพมหานคร',
            month: 'all',
            year: String(beYear),
          }),
        });

        if (!res.ok) continue;
        const json = (await res.json()) as {
          success?: boolean;
          data?: Array<{
            priceDate: string;
            priceData?: Array<{ OilTypeId: string; Price: number }>;
          }>;
        };

        if (Array.isArray(json.data)) {
          for (const row of json.data) {
            if (!row.priceDate || !Array.isArray(row.priceData)) continue;
            const dieselEntry = row.priceData.find(
              (p) =>
                String(p.OilTypeId).trim() === 'ดีเซล' ||
                String(p.OilTypeId).trim() === 'ดีเซล B10'
            );
            if (dieselEntry && typeof dieselEntry.Price === 'number') {
              const isoDate = row.priceDate.slice(0, 10);
              points.push({
                isoDate,
                priceDateRaw: row.priceDate,
                price: Number(dieselEntry.Price),
                source: 'pttor-history',
              });
            }
          }
        }
      } catch {
        // Ignore individual year errors when pttor.com is in maintenance
      }
    }
  }

  if (points.length > 0) {
    try {
      fs.writeFileSync(PTT_HISTORY_CACHE_PATH, JSON.stringify(points), 'utf-8');
    } catch {}
    return points;
  }

  // Own-system backup history (verified PTT OR seed + Cloud Store pttBackupCache + local cache + our own PTT sentLogs)
  const mergedFallback = new Map<string, PriceChangePoint>();
  for (const pt of VERIFIED_OFFICIAL_PTT_SEED) {
    mergedFallback.set(pt.isoDate, pt);
  }

  if (Array.isArray(scheduleStore.pttBackupCache?.priceChanges)) {
    for (const pt of scheduleStore.pttBackupCache.priceChanges) {
      if (pt?.isoDate && typeof pt?.price === 'number') {
        const existing = mergedFallback.get(pt.isoDate);
        if (!existing || String(pt.priceDateRaw) >= String(existing.priceDateRaw)) {
          mergedFallback.set(pt.isoDate, pt);
        }
      }
    }
  }

  try {
    if (fs.existsSync(PTT_HISTORY_CACHE_PATH)) {
      const cached = JSON.parse(fs.readFileSync(PTT_HISTORY_CACHE_PATH, 'utf-8'));
      if (Array.isArray(cached)) {
        for (const pt of cached) {
          if (pt?.isoDate && typeof pt?.price === 'number') {
            const existing = mergedFallback.get(pt.isoDate);
            if (!existing || String(pt.priceDateRaw) >= String(existing.priceDateRaw)) {
              mergedFallback.set(pt.isoDate, pt);
            }
          }
        }
      }
    }
  } catch {}

  if (Array.isArray(scheduleStore.sentLogs)) {
    for (const log of scheduleStore.sentLogs) {
      if (
        log?.isoDateBangkok &&
        log.isoDateBangkok > '2026-11-30' &&
        typeof log?.b10Price === 'number' &&
        log.b10Price > 10
      ) {
        const existing = mergedFallback.get(log.isoDateBangkok);
        const raw = log.priceEffectiveAt || `${log.isoDateBangkok}T05:00`;
        if (!existing || raw >= existing.priceDateRaw) {
          mergedFallback.set(log.isoDateBangkok, {
            isoDate: log.isoDateBangkok,
            priceDateRaw: raw,
            price: log.b10Price,
            source: 'pttor-history',
          });
        }
      }
    }
  }

  return Array.from(mergedFallback.values()).sort((a, b) => a.isoDate.localeCompare(b.isoDate));
}

const THAI_MONTH_NAMES_BY_NUM = [
  '',
  'ม.ค.',
  'ก.พ.',
  'มี.ค.',
  'เม.ย.',
  'พ.ค.',
  'มิ.ย.',
  'ก.ค.',
  'ส.ค.',
  'ก.ย.',
  'ต.ค.',
  'พ.ย.',
  'ธ.ค.',
];

function formatThaiEffectiveTextFromRaw(priceDateRaw: string): string {
  const m = String(priceDateRaw || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}:\d{2}))?/);
  if (!m) return priceDateRaw || 'ล่าสุด';
  const yr = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  const dy = parseInt(m[3], 10);
  const tm = m[4] || '05:00';
  const beYr = yr < 2400 ? yr + 543 : yr;
  const moName = THAI_MONTH_NAMES_BY_NUM[mo] || String(mo);
  return `ปรับราคาเมื่อ ${dy} ${moName} ${beYr} ${tm}`;
}

async function buildMonthlyB10Payload(year: number, month: number) {
  const todayIso = getThailandTodayIso();
  const [liveBoard, historyPoints] = await Promise.all([
    scrapePttOilPriceBoard(),
    fetchPttHistoricalDieselChanges(year),
  ]);

  const pointMap = new Map<string, PriceChangePoint>();
  for (const pt of historyPoints) {
    const existing = pointMap.get(pt.isoDate);
    if (!existing || String(pt.priceDateRaw) >= String(existing.priceDateRaw)) {
      pointMap.set(pt.isoDate, pt);
    }
  }

  const boardIsoDate = liveBoard.effectiveIsoDate || todayIso;
  const boardPriceDateRaw = `${boardIsoDate}T${liveBoard.effectiveTime || '05:00'}`;
  const existingOnBoardDate = pointMap.get(boardIsoDate);
  if (
    !existingOnBoardDate ||
    boardPriceDateRaw >= String(existingOnBoardDate.priceDateRaw)
  ) {
    pointMap.set(boardIsoDate, {
      isoDate: boardIsoDate,
      priceDateRaw: boardPriceDateRaw,
      price: liveBoard.b10Price,
      source: 'oilprice-board.aspx',
    });
  }

  const sortedChanges = Array.from(pointMap.values()).sort((a, b) =>
    a.isoDate.localeCompare(b.isoDate)
  );

  // If PTT OR history AJAX already published a newer intraday/today price than cached oilprice-board.aspx,
  // promote it to effectiveLiveBoard so UI cards, email subjects, and Rev.01 checks all use the real latest price!
  let latestEffectiveChange: PriceChangePoint | null = null;
  for (const ch of sortedChanges) {
    if (ch.isoDate <= todayIso) {
      if (
        !latestEffectiveChange ||
        String(ch.priceDateRaw) >= String(latestEffectiveChange.priceDateRaw)
      ) {
        latestEffectiveChange = ch;
      }
    }
  }

  const effectiveLiveBoard =
    latestEffectiveChange &&
    String(latestEffectiveChange.priceDateRaw) > boardPriceDateRaw
      ? {
          ...liveBoard,
          b10Price: latestEffectiveChange.price,
          effectiveIsoDate: latestEffectiveChange.isoDate,
          effectiveTime:
            latestEffectiveChange.priceDateRaw.slice(11, 16) || liveBoard.effectiveTime,
          effectiveText: liveBoard.isBackupCache
            ? liveBoard.effectiveText
            : formatThaiEffectiveTextFromRaw(latestEffectiveChange.priceDateRaw),
        }
      : liveBoard;

  // Automatically snapshot live official PTT OR data into our own permanent Cloud Store backup
  // whenever pttor.com is online so we never rely on third-party websites if pttor.com goes down!
  if (!liveBoard.isBackupCache && effectiveLiveBoard.b10Price > 10 && effectiveLiveBoard.b10Price < 200) {
    const prevBackup = scheduleStore.pttBackupCache;
    const recentChanges = sortedChanges.slice(-40);
    const shouldPersistBackup =
      !prevBackup ||
      Math.abs(prevBackup.b10Price - effectiveLiveBoard.b10Price) >= 0.005 ||
      prevBackup.effectiveIsoDate !== (effectiveLiveBoard.effectiveIsoDate || todayIso) ||
      prevBackup.effectiveTime !== (effectiveLiveBoard.effectiveTime || '05:00') ||
      (prevBackup.priceChanges?.length || 0) !== recentChanges.length ||
      Date.now() - Date.parse(prevBackup.savedAt || '0') > 6 * 60 * 60 * 1000;

    if (shouldPersistBackup) {
      scheduleStore = {
        ...scheduleStore,
        pttBackupCache: {
          savedAt: new Date().toISOString(),
          effectiveText: effectiveLiveBoard.effectiveText,
          effectiveIsoDate: effectiveLiveBoard.effectiveIsoDate || todayIso,
          effectiveTime: effectiveLiveBoard.effectiveTime || '05:00',
          b10Price: effectiveLiveBoard.b10Price,
          b10Name: effectiveLiveBoard.b10Name,
          b10LogoUrl: effectiveLiveBoard.b10LogoUrl,
          allBoardItems: effectiveLiveBoard.allBoardItems,
          priceChanges: recentChanges,
        },
      };
      saveScheduleStore(scheduleStore);
    }
  }

  const daysInMonth = new Date(year, month, 0).getDate();
  const dailySchedule: DailyScheduleItem[] = [];
  const firstDayIso = `${year}-${String(month).padStart(2, '0')}-01`;
  let previousDayPrice: number | null = null;
  for (const change of sortedChanges) {
    if (change.isoDate < firstDayIso) {
      previousDayPrice = change.price;
    } else {
      break;
    }
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const dayStr = String(day).padStart(2, '0');
    const monthStr = String(month).padStart(2, '0');
    const isoDate = `${year}-${monthStr}-${dayStr}`;
    const dateFormatted = `${dayStr}/${monthStr}/${year}`;

    let activeChange: PriceChangePoint | null = null;
    for (const change of sortedChanges) {
      if (change.isoDate <= isoDate) {
        activeChange = change;
      } else {
        break;
      }
    }

    const effectivePrice = activeChange ? activeChange.price : effectiveLiveBoard.b10Price;
    const priceDelta =
      previousDayPrice !== null ? Number((effectivePrice - previousDayPrice).toFixed(2)) : 0;
    const isChangeDay = Math.abs(priceDelta) >= 0.005;

    previousDayPrice = effectivePrice;

    dailySchedule.push({
      day,
      isoDate,
      dateFormatted,
      b10Price: effectivePrice,
      effectiveFrom: activeChange ? activeChange.priceDateRaw : boardPriceDateRaw,
      source: activeChange ? activeChange.source : 'oilprice-board.aspx',
      isChangeDay,
      priceDelta,
      isFuture: isoDate > todayIso,
    });
  }

  // Include the last price point from the prior year (before Jan 1) so January's first change computes accurate priceDelta
  const priorYearLastPoint = [...sortedChanges]
    .reverse()
    .find((c) => c.isoDate < `${year}-01-01`);
  const yearPriceChanges = sortedChanges.filter((c) => c.isoDate.startsWith(`${year}-`));

  return {
    todayIso,
    year,
    month,
    liveBoard: effectiveLiveBoard,
    priceChanges: priorYearLastPoint
      ? [priorYearLastPoint, ...yearPriceChanges]
      : yearPriceChanges,
    dailySchedule,
  };
}

function sanitizeOverridesNoFuture(
  overrides: Record<string, { b10?: string; ev?: string; forceBlank?: boolean }> | undefined | null
): Record<string, { b10?: string; ev?: string; forceBlank?: boolean }> {
  if (!overrides || typeof overrides !== 'object') return {};
  const todayIso = getThailandTodayIso();
  const cleaned: Record<string, { b10?: string; ev?: string; forceBlank?: boolean }> = {};
  for (const [isoDate, entry] of Object.entries(overrides)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) continue;
    // Never allow future dates to be populated via overrides
    if (isoDate > todayIso) continue;
    if (entry && typeof entry === 'object') {
      cleaned[isoDate] = entry;
    }
  }
  return cleaned;
}

function buildServerEmailHtml(
  dailySchedule: DailyScheduleItem[],
  effectiveText: string,
  defaultEvPrice: string,
  customOverrides: Record<string, { b10?: string; ev?: string; forceBlank?: boolean }>,
  revisionInfo?: { revision: number; previousPrice?: number; newPrice: number }
): string {
  const parsedEv = parseFloat(defaultEvPrice);
  const formattedDefaultEv = Number.isNaN(parsedEv) ? '9.60' : parsedEv.toFixed(2);

  const rowsHtml = dailySchedule
    .map((row) => {
      const override = customOverrides[row.isoDate];
      let isPopulated = !row.isFuture;
      if (row.isFuture) {
        isPopulated = false;
      } else if (override?.forceBlank === true) {
        isPopulated = false;
      } else if (
        override?.forceBlank === false ||
        override?.b10 !== undefined ||
        override?.ev !== undefined
      ) {
        isPopulated = true;
      }

      const b10Display = isPopulated
        ? override?.b10 !== undefined
          ? override.b10
          : row.b10Price.toFixed(2)
        : '';

      const evDisplay = isPopulated
        ? override?.ev !== undefined
          ? override.ev
          : formattedDefaultEv
        : '';

      return `
        <tr style="height: 28px; background-color: #FFFFFF;">
          <td style="border: 1px solid #000000; text-align: center; font-family: Calibri, Arial, sans-serif; font-size: 14px; color: #000000; padding: 3px 8px;">${row.dateFormatted}</td>
          <td style="border: 1px solid #000000; text-align: center; font-family: Calibri, Arial, sans-serif; font-size: 14px; font-weight: bold; color: #000000; padding: 3px 8px;">${b10Display}</td>
          <td style="border: 1px solid #000000; text-align: center; font-family: Calibri, Arial, sans-serif; font-size: 14px; font-weight: bold; color: #000000; padding: 3px 8px;">${evDisplay}</td>
        </tr>`;
    })
    .join('');

  const revTag =
    revisionInfo && revisionInfo.revision > 0
      ? `Rev.${String(revisionInfo.revision).padStart(2, '0')}`
      : '';
  const revisionBannerHtml =
    revisionInfo && revisionInfo.revision > 0
      ? `<div style="margin-bottom: 12px; padding: 8px 12px; background-color: #FEF3C7; border: 1px solid #F59E0B; border-radius: 6px; font-size: 13px; color: #92400E;">
    <strong>แจ้งอัปเดตแก้ไขราคาปรับระหว่างวัน (${revTag}):</strong> ราคาน้ำมันดีเซล B10 ปรับเปลี่ยน${
      typeof revisionInfo.previousPrice === 'number'
        ? `จาก <strong>${revisionInfo.previousPrice.toFixed(2)}</strong>`
        : ''
    } เป็น <strong>${revisionInfo.newPrice.toFixed(2)} บาท/ลิตร</strong>
  </div>`
      : '';

  return `<!DOCTYPE html>
<html lang="th">
<head>
  <meta charset="UTF-8">
</head>
<body style="margin: 0; padding: 16px; background-color: #FFFFFF; font-family: Calibri, Arial, sans-serif; color: #0F172A;">
  ${revisionBannerHtml}
  <div style="margin-bottom: 12px; font-size: 14px; color: #1E293B;">
    <strong>รายงานอัปเดตราคาน้ำมันดีเซล B10 (Fuel price B10 PTT) และ EV price${revTag ? ` (${revTag})` : ''}</strong><br/>
    <span style="font-size: 12px; color: #475569;">ข้อมูลอ้างอิงจาก: <a href="http://www.pttor.com/oilprice-board.aspx" style="color: #1D3C85;">http://www.pttor.com/oilprice-board.aspx</a> (${effectiveText || 'ล่าสุด'})</span>
  </div>

  <table cellpadding="0" cellspacing="0" style="border-collapse: collapse; border: 1px solid #000000; width: 440px; background-color: #FFFFFF;">
    <thead>
      <tr style="height: 44px; background-color: #FFFF99;">
        <th style="border: 1px solid #000000; background-color: #FFFF99; color: #0000FF; font-family: Calibri, Arial, sans-serif; font-size: 15px; font-weight: bold; text-align: center; width: 120px; padding: 6px 8px;">
          Date
        </th>
        <th style="border: 1px solid #000000; background-color: #FFFF99; color: #0000FF; font-family: Calibri, Arial, sans-serif; font-size: 15px; font-weight: bold; text-align: center; width: 205px; padding: 0; vertical-align: middle;">
          <div style="position: relative; width: 100%; height: 44px; display: block;">
            <div style="float: right; width: 0; height: 0; border-left: 7px solid transparent; border-top: 7px solid #FF0000;"></div>
            <div style="padding: 10px 8px 6px 8px; text-align: center;">
              <span style="display: inline-block; width: 14px; height: 18px; background-color: #FFFFFF; border-radius: 2px; vertical-align: middle; margin-right: 4px; text-align: center; line-height: 18px;">
                <span style="display: inline-block; width: 10px; height: 13px; border-radius: 50% 50% 50% 50% / 60% 60% 40% 40%; background: radial-gradient(circle at 50% 65%, #ED1C24 28%, #00AEEF 55%, #1D3C85 100%);"></span>
              </span>
              <span style="vertical-align: middle; color: #0000FF; font-weight: bold;">Fuel price B10 PTT</span>
            </div>
          </div>
        </th>
        <th style="border: 1px solid #000000; background-color: #FFFF99; color: #0000FF; font-family: Calibri, Arial, sans-serif; font-size: 15px; font-weight: bold; text-align: center; width: 115px; padding: 6px 8px;">
          EV price
        </th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>
</body>
</html>`;
}

// In-flight date lock to prevent concurrent duplicate sends on the same Thailand calendar date
const inFlightSendDates = new Set<string>();

// Hard-coded permanent lock dates that can NEVER be cleared or sent again on that day
const PERMANENT_SENT_DATES = new Set<string>([
  '2026-10-21',
  '2026-10-22',
  '2026-10-23',
  '2026-10-24',
  '2026-10-25',
  '2026-10-26',
  '2026-10-27',
  '2026-10-28',
  '2026-10-29',
]);

const LOCK_DIR = path.join(__dirname, '.sent_locks');
try {
  if (!fs.existsSync(LOCK_DIR)) fs.mkdirSync(LOCK_DIR, { recursive: true });
} catch {}

function getLockFilePath(isoDateBangkok: string): string {
  return path.join(LOCK_DIR, `${isoDateBangkok}.lock`);
}

function getTmpLockFilePath(isoDateBangkok: string): string {
  return path.join('/tmp', `ptt_b10_${isoDateBangkok}.lock`);
}

function isDateAlreadySent(isoDateBangkok: string): boolean {
  if (PERMANENT_SENT_DATES.has(isoDateBangkok)) return true;

  try {
    if (fs.existsSync(getLockFilePath(isoDateBangkok))) return true;
    if (fs.existsSync(getTmpLockFilePath(isoDateBangkok))) return true;
  } catch {}

  if (scheduleStore.sentDateLocks && scheduleStore.sentDateLocks[isoDateBangkok]) {
    return true;
  }

  if (
    Array.isArray(scheduleStore.sentLogs) &&
    scheduleStore.sentLogs.some((l) => l.isoDateBangkok === isoDateBangkok)
  ) {
    return true;
  }

  return false;
}

function recordPermanentDateLock(isoDateBangkok: string, log: SentEmailLog): void {
  PERMANENT_SENT_DATES.add(isoDateBangkok);
  try {
    if (!fs.existsSync(LOCK_DIR)) fs.mkdirSync(LOCK_DIR, { recursive: true });
    fs.writeFileSync(getLockFilePath(isoDateBangkok), JSON.stringify(log, null, 2), 'utf-8');
  } catch {}
  try {
    fs.writeFileSync(getTmpLockFilePath(isoDateBangkok), JSON.stringify(log, null, 2), 'utf-8');
  } catch {}
}

function getSentLogForDate(isoDateBangkok: string): SentEmailLog | null {
  const candidates: SentEmailLog[] = [];
  if (scheduleStore.sentDateLocks && scheduleStore.sentDateLocks[isoDateBangkok]) {
    candidates.push(scheduleStore.sentDateLocks[isoDateBangkok]);
  }
  for (const log of scheduleStore.sentLogs || []) {
    if (log && log.isoDateBangkok === isoDateBangkok) {
      candidates.push(log);
    }
  }
  if (candidates.length > 0) {
    candidates.sort((a, b) => {
      const revCmp = Number(b.revision || 0) - Number(a.revision || 0);
      if (revCmp !== 0) return revCmp;
      return String(b.sentAt || '').localeCompare(String(a.sentAt || ''));
    });
    return candidates[0];
  }

  // Check persistent disk locks
  try {
    const p1 = getLockFilePath(isoDateBangkok);
    if (fs.existsSync(p1)) {
      const parsed = JSON.parse(fs.readFileSync(p1, 'utf-8'));
      if (parsed && parsed.isoDateBangkok) return parsed;
    }
    const p2 = getTmpLockFilePath(isoDateBangkok);
    if (fs.existsSync(p2)) {
      const parsed = JSON.parse(fs.readFileSync(p2, 'utf-8'));
      if (parsed && parsed.isoDateBangkok) return parsed;
    }
  } catch {}

  if (PERMANENT_SENT_DATES.has(isoDateBangkok)) {
    return {
      id: `hardlock_${isoDateBangkok}`,
      sentAt: new Date().toISOString(),
      isoDateBangkok,
      recipients: scheduleStore.recipients,
      subject: scheduleStore.customSubject,
      b10Price: 43.54,
      triggerType: 'auto_scheduled_date',
      channel: 'server_smtp',
    };
  }

  return null;
}

function formatTimeBangkok(isoTimestamp: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Bangkok',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(isoTimestamp));
  } catch {
    return '';
  }
}

async function sendServerSmtpEmail(
  triggerType: SentEmailLog['triggerType'],
  overrideYear?: number,
  overrideMonth?: number,
  force: boolean = false,
  revisionOptions?: { revision?: number; previousPrice?: number }
): Promise<SentEmailLog> {
  if (!isSmtpConfigured()) {
    throw new Error(
      'ยังไม่ได้ตั้งค่า SMTP_USER และ SMTP_PASS (Gmail App Password) ใน Secrets ของระบบ'
    );
  }

  if (scheduleStore.recipients.length === 0) {
    throw new Error('กรุณาเพิ่มรายชื่ออีเมลผู้รับอย่างน้อย 1 รายการ');
  }

  const todayIso = getThailandTodayIso();
  const [tY, tM, tD] = todayIso.split('-');
  const formattedTodayThai = `${tD}/${tM}/${tY}`;

  const requestedRevision = Number(revisionOptions?.revision || 0);
  const existingLogToday = getSentLogForDate(todayIso);
  const isValidRevisionSend =
    requestedRevision > 0 &&
    Boolean(existingLogToday) &&
    requestedRevision > Number(existingLogToday?.revision || 0);

  // Strict Duplicate-Send Prevention: Block duplicate sends on same day unless forced or a higher Rev.XX revision
  if (!force && !isValidRevisionSend && existingLogToday) {
    const sentTimeStr = formatTimeBangkok(existingLogToday.sentAt);
    throw new Error(
      `ระบบป้องกันการส่งซ้ำ: วันนี้ (${formattedTodayThai}) มีการส่งอีเมลแจ้งเตือนไปแล้วเมื่อเวลา ${sentTimeStr} น. ระบบจึงล็อกไม่ให้ส่งซ้ำอีกในวันนี้`
    );
  }

  if (inFlightSendDates.has(todayIso)) {
    throw new Error(
      `ระบบป้องกันการส่งซ้ำ: กำลังดำเนินการส่งอีเมลของวันนี้ (${formattedTodayThai}) อยู่ กรุณารอสักครู่`
    );
  }

  inFlightSendDates.add(todayIso);
  try {
    const [defaultYear, defaultMonth] = todayIso.split('-').map(Number);
    const targetYear = overrideYear || defaultYear;
    const targetMonth = overrideMonth || defaultMonth;

    const payload = await buildMonthlyB10Payload(targetYear, targetMonth);
    const todayRow = payload.dailySchedule.find((r) => r.isoDate === todayIso);
    const currentEffectiveB10Price =
      todayRow && typeof todayRow.b10Price === 'number'
        ? todayRow.b10Price
        : payload.liveBoard.b10Price;
    const currentEffectiveAt =
      todayRow?.effectiveFrom ||
      `${payload.liveBoard.effectiveIsoDate || todayIso}T${payload.liveBoard.effectiveTime || '05:00'}`;

    // Extra guard for intraday revisions: abort if live price actually matches last sent price OR is from an older date/timestamp
    if (isValidRevisionSend && existingLogToday) {
      if (Math.abs(currentEffectiveB10Price - existingLogToday.b10Price) < 0.005) {
        throw new Error(
          `ราคาน้ำมัน B10 ล่าสุด (${currentEffectiveB10Price.toFixed(2)}) เท่ากับราคาที่ส่งไปแล้ว จึงไม่ส่ง Rev.${String(requestedRevision).padStart(2, '0')} ซ้ำ`
        );
      }
      if (!currentEffectiveAt.startsWith(todayIso)) {
        throw new Error(
          `ราคาที่ดึงได้มีวันที่มีผล (${currentEffectiveAt}) ไม่ใช่วันนี้ (${todayIso}) จึงไม่ส่ง Rev.${String(requestedRevision).padStart(2, '0')} เพื่อกันส่งย้อนราคาเก่า`
        );
      }
      if (
        existingLogToday.priceEffectiveAt &&
        currentEffectiveAt <= existingLogToday.priceEffectiveAt
      ) {
        throw new Error(
          `เวลาที่มีผลของราคา (${currentEffectiveAt}) ไม่ใหม่กว่ารอบล่าสุด (${existingLogToday.priceEffectiveAt}) จึงไม่ส่ง Rev.${String(requestedRevision).padStart(2, '0')}`
        );
      }
    }

    const revSuffix =
      requestedRevision > 0 ? ` (Rev.${String(requestedRevision).padStart(2, '0')})` : '';

    const resolvedSubject =
      scheduleStore.customSubject
        .replace('{today}', formattedTodayThai)
        .replace('{price}', currentEffectiveB10Price.toFixed(2))
        .replace('{month}', String(targetMonth).padStart(2, '0'))
        .replace('{year}', String(targetYear)) + revSuffix;

    const htmlBody = buildServerEmailHtml(
      payload.dailySchedule,
      payload.liveBoard.effectiveText,
      scheduleStore.defaultEvPrice,
      scheduleStore.customOverrides,
      requestedRevision > 0
        ? {
            revision: requestedRevision,
            previousPrice:
              revisionOptions?.previousPrice ?? existingLogToday?.b10Price,
            newPrice: currentEffectiveB10Price,
          }
        : undefined
    );

    const host = process.env.SMTP_HOST?.trim() || 'smtp.gmail.com';
    const port = parseInt(process.env.SMTP_PORT || '465', 10);
    const user = process.env.SMTP_USER!.trim();
    const pass = process.env.SMTP_PASS!.trim();

    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
    });

    const senderDisplayName =
      '(ระบบแจ้งเตือนอัตโนมัติ) อัปเดตราคาน้ำมันดีเซล B10 และ EV Price';

    const info = await transporter.sendMail({
      from: `"${senderDisplayName}" <${user}>`,
      to: scheduleStore.recipients.join(', '),
      subject: resolvedSubject,
      html: htmlBody,
    });

    const newLog: SentEmailLog = {
      id: info.messageId || String(Date.now()),
      sentAt: new Date().toISOString(),
      isoDateBangkok: todayIso,
      recipients: [...scheduleStore.recipients],
      subject: resolvedSubject,
      b10Price: currentEffectiveB10Price,
      triggerType,
      channel: 'server_smtp',
      priceEffectiveAt: currentEffectiveAt,
      ...(requestedRevision > 0
        ? {
            revision: requestedRevision,
            previousPrice: revisionOptions?.previousPrice ?? existingLogToday?.b10Price,
          }
        : {}),
    };

    scheduleStore.sentLogs = deduplicateAndSortSentLogs([newLog, ...scheduleStore.sentLogs]);
    scheduleStore.sentDateLocks = {
      ...(scheduleStore.sentDateLocks || {}),
      [todayIso]: newLog,
    };
    scheduleStore.lastSentDateBangkok = todayIso;
    scheduleStore.updatedAt = Math.max((scheduleStore.updatedAt || 0) + 1, Date.now());
    saveScheduleStore(scheduleStore);
    recordPermanentDateLock(todayIso, newLog);
    return newLog;
  } finally {
    inFlightSendDates.delete(todayIso);
  }
}

// 24/7 Server-Side Background Cron Worker
let isCronRunning = false;
let lastIntradayRevisionCheckAt = 0;

async function runBackgroundScheduleTick(forceRevisionCheck: boolean = false) {
  // Run automatic scheduled/revision sends ONLY on the production Render server (prevent dev/preview sandbox from racing with Render!)
  const isProductionSender = Boolean(
    process.env.RENDER ||
      process.env.RENDER_EXTERNAL_URL ||
      process.env.ENABLE_LOCAL_CRON === 'true'
  );
  if (!isProductionSender) return;

  if (isCronRunning) return;
  await ensureCloudHydrated();
  if (!scheduleStore.autoEnabled || scheduleStore.recipients.length === 0) return;
  if (!isSmtpConfigured()) return;

  const todayIso = getThailandTodayIso();
  if (inFlightSendDates.has(todayIso)) {
    return;
  }

  const alreadySentToday = isDateAlreadySent(todayIso);
  const existingTodayLog = alreadySentToday ? getSentLogForDate(todayIso) : null;

  isCronRunning = true;
  try {
    const nowTime = getThailandNowTime(); // HH:mm
    const [tYear, tMonth, tDay] = todayIso.split('-').map(Number);
    const lastDayOfMonth = new Date(tYear, tMonth, 0).getDate();

    const isScheduledDateToday =
      scheduleStore.scheduledDays.includes(tDay) ||
      (scheduleStore.includeEndOfMonth && tDay === lastDayOfMonth);

    const mode = scheduleStore.triggerMode;

    // Check trigger window: current time must be >= scheduledTime and within the morning window (up to 10:30 AM)
    // This allows Google Apps Script or external pings between 08:00-09:30 AM to trigger the send reliably!
    const [schedH, schedM] = scheduleStore.scheduledTime.split(':').map(Number);
    const [nowH, nowM] = nowTime.split(':').map(Number);
    const schedTotalMins = (schedH || 0) * 60 + (schedM || 0);
    const nowTotalMins = (nowH || 0) * 60 + (nowM || 0);
    const isWithinTriggerWindow =
      nowTotalMins >= schedTotalMins && nowTotalMins <= schedTotalMins + 150;

    // 0. Intraday Price-Revision Auto-Alert (Rev.01, Rev.02, ...) on scheduled send days
    // STRICT ANTI-PING-PONG GUARDS:
    //  a) Checks BOTH pttor-history AJAX and oilprice-board.aspx
    //  b) Only triggers when the new price's effective date IS TODAY (never from a stale cached yesterday board!)
    //  c) Only triggers when priceEffectiveAt is strictly newer than the last sent log's priceEffectiveAt
    if (alreadySentToday && existingTodayLog) {
      if (isScheduledDateToday && nowTotalMins >= schedTotalMins) {
        const nowMs = Date.now();
        if (forceRevisionCheck || nowMs - lastIntradayRevisionCheckAt >= 5 * 60 * 1000) {
          lastIntradayRevisionCheckAt = nowMs;
          const payload = await buildMonthlyB10Payload(tYear, tMonth);
          // Never trigger automatic intraday Rev.XX while pttor.com is down and system is serving backup cache
          if (payload.liveBoard.isBackupCache) {
            return;
          }
          const todayRow = payload.dailySchedule.find((r) => r.isoDate === todayIso);
          const livePrice =
            todayRow && typeof todayRow.b10Price === 'number'
              ? todayRow.b10Price
              : payload.liveBoard.b10Price;
          const liveEffectiveAt =
            todayRow?.effectiveFrom ||
            `${payload.liveBoard.effectiveIsoDate || ''}T${payload.liveBoard.effectiveTime || '05:00'}`;
          const isEffectiveToday = liveEffectiveAt.startsWith(todayIso);
          const isNewerTimestamp =
            !existingTodayLog.priceEffectiveAt ||
            liveEffectiveAt > existingTodayLog.priceEffectiveAt;

          if (
            isEffectiveToday &&
            isNewerTimestamp &&
            livePrice > 10 &&
            livePrice < 200 &&
            Math.abs(livePrice - existingTodayLog.b10Price) >= 0.005
          ) {
            const nextRevision = Number(existingTodayLog.revision || 0) + 1;
            const revTag = `Rev.${String(nextRevision).padStart(2, '0')}`;
            console.log(
              `[Server Cron] Intraday B10 price revision detected on ${todayIso} (${liveEffectiveAt}): ${existingTodayLog.b10Price} -> ${livePrice}. Sending ${revTag}.`
            );
            await sendServerSmtpEmail('auto_price_revision', undefined, undefined, false, {
              revision: nextRevision,
              previousPrice: existingTodayLog.b10Price,
            });
          }
        }
      }
      return;
    }

    // 1. Specific Dates of Month (01, 10, 20, End of Month)
    if (
      (mode === 'specific_dates' || mode === 'specific_dates_and_change') &&
      isScheduledDateToday &&
      isWithinTriggerWindow
    ) {
      console.log(`[Server Cron] Sending scheduled monthly email for ${todayIso} at ${nowTime}`);
      await sendServerSmtpEmail('auto_scheduled_date');
      return;
    }

    // 2. Daily Scheduled Time
    if (mode === 'daily_time' && isWithinTriggerWindow) {
      console.log(`[Server Cron] Sending daily scheduled email for ${todayIso} at ${nowTime}`);
      await sendServerSmtpEmail('auto_daily');
      return;
    }

    // 3. On Price Change
    if (mode === 'on_price_change' || mode === 'specific_dates_and_change') {
      if (scheduleStore.sentLogs.length > 0) {
        const payload = await buildMonthlyB10Payload(tYear, tMonth);
        const todayRow = payload.dailySchedule.find((r) => r.isoDate === todayIso);
        const livePrice =
          todayRow && typeof todayRow.b10Price === 'number'
            ? todayRow.b10Price
            : payload.liveBoard.b10Price;
        const lastLoggedPrice = scheduleStore.sentLogs[0].b10Price;
        if (Math.abs(livePrice - lastLoggedPrice) >= 0.005) {
          console.log(
            `[Server Cron] Price change detected (${lastLoggedPrice} -> ${livePrice}). Sending email.`
          );
          await sendServerSmtpEmail('auto_price_change');
        }
      }
    }
  } catch (err) {
    console.error('[Server Cron] Error in background schedule check:', err);
  } finally {
    isCronRunning = false;
  }
}

const RENDER_PRODUCTION_URL = 'https://oil-price-myfr.onrender.com';
let isRenderSyncing = false;

async function syncWithRenderProduction(): Promise<void> {
  // Avoid self-sync if running on Render itself
  if (process.env.RENDER || process.env.RENDER_EXTERNAL_URL) return;
  if (isRenderSyncing) return;
  isRenderSyncing = true;

  try {

    const res = await fetch(`${RENDER_PRODUCTION_URL}/api/schedule-config`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return;
    const data = (await res.json()) as any;
    const remoteCfg = data?.config;
    if (!remoteCfg) return;

    let localChanged = false;

    // 1. Two-way merge recipients (union of local + Render, excluding paragon.lg01@gmail.com)
    const remoteRecipients: string[] = Array.isArray(remoteCfg.recipients) ? remoteCfg.recipients : [];
    const seenRecip = new Set(scheduleStore.recipients.map((r) => r.toLowerCase()));
    const mergedRecipients = [...scheduleStore.recipients];
    for (const r of remoteRecipients) {
      const clean = String(r || '').trim();
      if (
        clean &&
        clean.toLowerCase() !== 'paragon.lg01@gmail.com' &&
        !seenRecip.has(clean.toLowerCase())
      ) {
        seenRecip.add(clean.toLowerCase());
        mergedRecipients.push(clean);
        localChanged = true;
      }
    }

    // 2. Two-way merge sentLogs by isoDateBangkok (filter out phantom unconfirmed 2026-10-30 logs)
    const remoteLogs: SentEmailLog[] = Array.isArray(remoteCfg.sentLogs)
      ? remoteCfg.sentLogs.filter(
          (l: any) =>
            !(
              l.isoDateBangkok === '2026-10-30' &&
              (String(l.id).startsWith('sync_') || String(l.id).startsWith('sent_'))
            )
        )
      : [];
    const combinedLogs = deduplicateAndSortSentLogs([...scheduleStore.sentLogs, ...remoteLogs]);
    if (combinedLogs.length !== scheduleStore.sentLogs.length) {
      localChanged = true;
    }

    // 3. Sync schedule settings if Render has a newer user edit
    const remoteUpdatedAt = typeof remoteCfg.updatedAt === 'number' ? remoteCfg.updatedAt : 0;
    const localUpdatedAt = scheduleStore.updatedAt || 0;
    let mergedScheduledDays = scheduleStore.scheduledDays;
    let mergedIncludeEndOfMonth = scheduleStore.includeEndOfMonth;
    let mergedScheduledTime = scheduleStore.scheduledTime;
    let nextUpdatedAt = Math.max(localUpdatedAt, remoteUpdatedAt);

    if (remoteUpdatedAt > localUpdatedAt && Array.isArray(remoteCfg.scheduledDays)) {
      mergedScheduledDays = remoteCfg.scheduledDays;
      if (typeof remoteCfg.includeEndOfMonth === 'boolean') {
        mergedIncludeEndOfMonth = remoteCfg.includeEndOfMonth;
      }
      if (typeof remoteCfg.scheduledTime === 'string') {
        mergedScheduledTime = remoteCfg.scheduledTime;
      }
      localChanged = true;
    }

    if (localChanged) {
      const updatedLocks = { ...(scheduleStore.sentDateLocks || {}) };
      for (const l of combinedLogs) {
        if (l?.isoDateBangkok) updatedLocks[l.isoDateBangkok] = l;
      }
      scheduleStore = {
        ...scheduleStore,
        recipients: mergedRecipients,
        scheduledDays: mergedScheduledDays,
        includeEndOfMonth: mergedIncludeEndOfMonth,
        scheduledTime: mergedScheduledTime,
        sentLogs: combinedLogs,
        sentDateLocks: updatedLocks,
        lastSentDateBangkok: combinedLogs[0]?.isoDateBangkok || scheduleStore.lastSentDateBangkok,
        updatedAt: nextUpdatedAt,
      };
      saveScheduleStore(scheduleStore);
    }

    // 4. Check if Render is missing any recipients, scheduledDays, or sentLogs (e.g. after Render Free Tier spin-down)
    const remoteRecipLower = new Set(remoteRecipients.map((r) => String(r || '').trim().toLowerCase()));
    const renderMissingRecipients = scheduleStore.recipients.some(
      (r) => !remoteRecipLower.has(r.toLowerCase())
    );

    const remoteTop8Dates = remoteLogs
      .slice(0, 8)
      .map(
        (l) =>
          `${l?.isoDateBangkok}#r${Number(l?.revision || 0)}:${Array.isArray(l?.recipients) ? l.recipients.length : 0}`
      )
      .join('|');
    const localTop8Dates = scheduleStore.sentLogs
      .slice(0, 8)
      .map(
        (l) =>
          `${l?.isoDateBangkok}#r${Number(l?.revision || 0)}:${Array.isArray(l?.recipients) ? l.recipients.length : 0}`
      )
      .join('|');
    const renderNeedsLogOrderFix = remoteTop8Dates !== localTop8Dates;

    const logsToPushToRender = renderNeedsLogOrderFix
      ? [...scheduleStore.sentLogs]
          .slice(0, 9)
          .sort((a, b) => {
            const cmp = a.isoDateBangkok.localeCompare(b.isoDateBangkok);
            if (cmp !== 0) return cmp;
            return Number(a.revision || 0) - Number(b.revision || 0);
          })
          .map((l) => ({
            ...l,
            id: l.id || `sync_${l.isoDateBangkok.replace(/-/g, '')}_r${Number(l.revision || 0)}_${Date.now()}`,
          }))
      : [];

    const remoteDaysStr = JSON.stringify(
      Array.isArray(remoteCfg.scheduledDays) ? [...remoteCfg.scheduledDays].sort((a, b) => a - b) : []
    );
    const localDaysStr = JSON.stringify([...scheduleStore.scheduledDays].sort((a, b) => a - b));
    const renderNeedsSchedulePush = remoteDaysStr !== localDaysStr && localUpdatedAt >= remoteUpdatedAt;

    if (renderMissingRecipients || logsToPushToRender.length > 0 || renderNeedsSchedulePush) {
      await fetch(`${RENDER_PRODUCTION_URL}/api/schedule-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipients: scheduleStore.recipients,
          autoEnabled: scheduleStore.autoEnabled,
          triggerMode: scheduleStore.triggerMode,
          scheduledDays: scheduleStore.scheduledDays,
          includeEndOfMonth: scheduleStore.includeEndOfMonth,
          scheduledTime: scheduleStore.scheduledTime,
          defaultEvPrice: scheduleStore.defaultEvPrice,
          customSubject: scheduleStore.customSubject,
          ...(logsToPushToRender.length > 0 ? { sentLogs: logsToPushToRender } : {}),
          updatedAt: Math.max(Date.now(), scheduleStore.updatedAt || 0),
          fromRenderSync: true,
        }),
      });
    }
  } catch (err) {
    // Ignore transient network errors when pinging Render
  } finally {
    isRenderSyncing = false;
  }
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  app.use(express.json());

  // 1. Live PTT B10 Price Board & Monthly Schedule API
  app.get('/api/ptt-b10', async (req, res) => {
    try {
      await ensureCloudHydrated();
      const todayIso = getThailandTodayIso();
      const [defaultYear, defaultMonth] = todayIso.split('-').map(Number);

      const year = req.query.year ? parseInt(String(req.query.year), 10) : defaultYear;
      const month = req.query.month ? parseInt(String(req.query.month), 10) : defaultMonth;

      const payload = await buildMonthlyB10Payload(year, month);

      res.json({
        success: true,
        sourceUrl: SOURCE_BOARD_URL,
        todayThailand: payload.todayIso,
        year: payload.year,
        month: payload.month,
        liveBoard: payload.liveBoard,
        priceChanges: payload.priceChanges,
        dailySchedule: payload.dailySchedule,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown error fetching PTT oil price board';
      res.status(500).json({
        success: false,
        error: message,
        sourceUrl: SOURCE_BOARD_URL,
      });
    }
  });

  // 1b. Standalone Print-Ready Sheet Page (bypasses iframe print sandbox restrictions)
  app.get('/api/print-sheet', async (req, res) => {
    try {
      const todayIso = getThailandTodayIso();
      const [defaultYear, defaultMonth] = todayIso.split('-').map(Number);

      const year = req.query.year ? parseInt(String(req.query.year), 10) : defaultYear;
      const month = req.query.month ? parseInt(String(req.query.month), 10) : defaultMonth;
      const evParam = req.query.ev ? String(req.query.ev) : scheduleStore.defaultEvPrice;

      let overrides = scheduleStore.customOverrides || {};
      if (typeof req.query.overrides === 'string' && req.query.overrides.trim()) {
        try {
          overrides = JSON.parse(req.query.overrides);
        } catch {
          // fallback to server store overrides
        }
      }

      const payload = await buildMonthlyB10Payload(year, month);
      const parsedEv = parseFloat(evParam);
      const formattedEv = Number.isNaN(parsedEv) ? '9.60' : parsedEv.toFixed(2);

      const rowsHtml = payload.dailySchedule
        .map((row) => {
          const ov = overrides[row.isoDate];
          let isPopulated = !row.isFuture;
          if (row.isFuture) {
            isPopulated = false;
          } else if (ov?.forceBlank === true) {
            isPopulated = false;
          } else if (ov?.forceBlank === false || ov?.b10 !== undefined || ov?.ev !== undefined) {
            isPopulated = true;
          }

          const b10Display = isPopulated
            ? ov?.b10 !== undefined
              ? ov.b10
              : row.b10Price.toFixed(2)
            : '';
          const evDisplay = isPopulated
            ? ov?.ev !== undefined
              ? ov.ev
              : formattedEv
            : '';

          return `
            <tr>
              <td class="cell-date">${row.dateFormatted}</td>
              <td class="cell-num">${b10Display}</td>
              <td class="cell-num">${evDisplay}</td>
            </tr>`;
        })
        .join('');

      const monthStr = String(month).padStart(2, '0');
      const html = `<!DOCTYPE html>
<html lang="th">
<head>
  <meta charset="UTF-8" />
  <title>พิมพ์ตารางราคาน้ำมันดีเซล B10 (${monthStr}/${year})</title>
  <style>
    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    body {
      margin: 0;
      padding: 24px;
      font-family: Calibri, 'Plus Jakarta Sans', 'IBM Plex Sans Thai', Arial, sans-serif;
      background: #F8FAFC;
      color: #0F172A;
      display: flex;
      flex-direction: column;
      align-items: center;
    }
    .toolbar {
      width: 100%;
      max-width: 460px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 16px;
      padding: 10px 14px;
      background: #FFFFFF;
      border: 1px solid #CBD5E1;
      border-radius: 10px;
    }
    .btn-print {
      background: #1D3C85;
      color: #FFFFFF;
      border: none;
      padding: 8px 16px;
      border-radius: 6px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn-print:hover {
      background: #152C63;
    }
    table.sheet {
      border-collapse: collapse;
      border: 1px solid #000000;
      width: 454px;
      background: #FFFFFF;
    }
    table.sheet th,
    table.sheet td {
      border: 1px solid #000000;
    }
    table.sheet thead tr {
      height: 46px;
      background-color: #FFFF99 !important;
    }
    table.sheet th {
      background-color: #FFFF99 !important;
      color: #0000FF !important;
      font-size: 15px;
      font-weight: bold;
      text-align: center;
      position: relative;
      padding: 0 8px;
    }
    .comment-triangle {
      position: absolute;
      top: 0;
      right: 0;
      width: 0;
      height: 0;
      border-left: 7px solid transparent;
      border-top: 7px solid #FF0000;
    }
    .header-b10-inner {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    table.sheet tbody tr {
      height: 30px;
      background-color: #FFFFFF;
    }
    td.cell-date {
      text-align: center;
      font-size: 15px;
      font-weight: normal;
      color: #000000;
      font-variant-numeric: tabular-nums;
    }
    td.cell-num {
      text-align: center;
      font-size: 15px;
      font-weight: bold;
      color: #000000;
      font-variant-numeric: tabular-nums;
    }
    @media print {
      body {
        background: #FFFFFF;
        padding: 0;
      }
      .toolbar {
        display: none !important;
      }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <span style="font-size: 13px; font-weight: 600; color: #334155;">ตารางราคาน้ำมันดีเซล B10 (${monthStr}/${year})</span>
    <button type="button" class="btn-print" onclick="window.print()">สั่งพิมพ์ / บันทึก PDF</button>
  </div>

  <table class="sheet">
    <thead>
      <tr>
        <th style="width: 124px;">Date</th>
        <th style="width: 212px;">
          <div class="comment-triangle"></div>
          <div class="header-b10-inner">
            <svg viewBox="0 0 36 46" width="18" height="23" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path d="M18 1.5C18 1.5 3.5 18.2 3.5 29.5C3.5 37.5081 9.99187 44 18 44C26.0081 44 32.5 37.5081 32.5 29.5C32.5 18.2 18 1.5 18 1.5Z" fill="#1D3C85" />
              <path d="M18 9.5C18 9.5 8 21.8 8 30.2C8 35.7228 12.4772 40.2 18 40.2C23.5228 40.2 28 35.7228 28 30.2C28 21.8 18 9.5 18 9.5Z" fill="#00AEEF" />
              <path d="M18 18.5C18 18.5 12.2 26.2 12.2 31.4C12.2 34.6033 14.7967 37.2 18 37.2C21.2033 37.2 23.8 34.6033 23.8 31.4C23.8 26.2 18 18.5 18 18.5Z" fill="#ED1C24" />
            </svg>
            <span>Fuel price B10 PTT</span>
          </div>
        </th>
        <th style="width: 118px;">EV price</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>

  <script>
    window.addEventListener('load', function () {
      setTimeout(function () {
        window.print();
      }, 250);
    });
  </script>
</body>
</html>`;

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(html);
    } catch (error) {
      res.status(500).send('ไม่สามารถสร้างหน้าสำหรับพิมพ์ได้');
    }
  });

  // Dedicated Binary ZIP Download Endpoint
  app.get('/api/download-zip', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const candidates = [
      path.join(__dirname, 'public', 'ptt-b10-oil-tracker.zip'),
      path.join(process.cwd(), 'public', 'ptt-b10-oil-tracker.zip'),
    ];
    let foundPath = candidates.find((p) => fs.existsSync(p));
    if (!foundPath) {
      try {
        const targetZip = path.join(process.cwd(), 'public', 'ptt-b10-oil-tracker.zip');
        fs.mkdirSync(path.dirname(targetZip), { recursive: true });
        execSync(
          `python3 -c 'import os,zipfile;ex={"node_modules",".git","dist",".next",".sent_locks",".aistudio"};zf=zipfile.ZipFile("public/ptt-b10-oil-tracker.zip","w",zipfile.ZIP_DEFLATED);[zf.write(os.path.join(r,f),os.path.relpath(os.path.join(r,f),".")) for r,ds,fs in os.walk(".") if not ds.__setitem__(slice(None),[d for d in ds if d not in ex]) for f in fs if f!="ptt-b10-oil-tracker.zip"];zf.close()'`,
          { cwd: process.cwd() }
        );
        if (fs.existsSync(targetZip)) {
          foundPath = targetZip;
        }
      } catch (err) {
        console.error('[ZIP] Failed to build zip on the fly:', err);
      }
    }

    if (foundPath && fs.existsSync(foundPath)) {
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="ptt-b10-oil-tracker.zip"');
      res.sendFile(foundPath);
    } else {
      res.status(404).send('ZIP file not found');
    }
  });

  // Direct single-file download or copy for src/App.tsx so user can update GitHub in 10 seconds
  app.get('/api/download-app-tsx', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const appTsxPath = path.join(process.cwd(), 'src', 'App.tsx');
    if (fs.existsSync(appTsxPath)) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="App.tsx"');
      res.sendFile(appTsxPath);
    } else {
      res.status(404).send('App.tsx not found');
    }
  });

  app.get('/api/download-email-manager-tsx', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const filePath = path.join(process.cwd(), 'src', 'components', 'EmailAlertManager.tsx');
    if (fs.existsSync(filePath)) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="EmailAlertManager.tsx"');
      res.sendFile(filePath);
    } else {
      res.status(404).send('EmailAlertManager.tsx not found');
    }
  });

  app.get('/api/download-server-ts', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const filePath = path.join(process.cwd(), 'server.ts');
    if (fs.existsSync(filePath)) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="server.ts"');
      res.sendFile(filePath);
    } else {
      res.status(404).send('server.ts not found');
    }
  });

  app.get('/render-update', (_req, res) => {
    const appTsxPath = path.join(process.cwd(), 'src', 'App.tsx');
    const appTsxContent = fs.existsSync(appTsxPath) ? fs.readFileSync(appTsxPath, 'utf-8') : '';
    const html = `<!DOCTYPE html>
<html lang="th">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>อัปเดตโค้ดสำหรับ Render (เดือนปัจจุบันอัตโนมัติ)</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 24px; }
    .card { max-width: 760px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 24px; box-shadow: 0 4px 16px rgba(15,23,42,0.05); }
    h1 { font-size: 20px; margin: 0 0 8px; color: #1d3c85; }
    p { font-size: 14px; line-height: 1.6; color: #334155; margin: 0 0 16px; }
    .btn-row { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 20px; }
    .btn { display: inline-flex; align-items: center; gap: 8px; padding: 12px 18px; border-radius: 10px; font-weight: 700; font-size: 14px; text-decoration: none; cursor: pointer; border: none; }
    .btn-primary { background: #059669; color: #fff; }
    .btn-primary:hover { background: #047857; }
    .btn-blue { background: #1d3c85; color: #fff; }
    .btn-blue:hover { background: #152c63; }
    .btn-outline { background: #f1f5f9; color: #0f172a; border: 1px solid #cbd5e1; }
    textarea { width: 100%; height: 260px; font-family: monospace; font-size: 12px; padding: 12px; border-radius: 8px; border: 1px solid #cbd5e1; background: #f8fafc; box-sizing: border-box; }
    .steps { background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 10px; padding: 14px 18px; margin-bottom: 18px; font-size: 13.5px; line-height: 1.7; }
  </style>
</head>
<body>
  <div class="card">
    <h1>ดาวน์โหลดโค้ดสำหรับอัปเดต Render (ตั้งค่าเดือน/ปีปัจจุบันอัตโนมัติ)</h1>
    <p>หน้านี้เชื่อมต่อตรงจากเซิร์ฟเวอร์ AI Studio คุณสามารถเลือกดาวน์โหลดเป็นไฟล์ <strong>ZIP ทั้งโปรเจกต์</strong> หรือ <strong>คัดลอกเฉพาะไฟล์ src/App.tsx</strong> ไปวางทับบน GitHub ได้ทันที</p>
    <div class="steps">
      <strong>วิธีที่เร็วที่สุด (ใช้เวลา 15 วินาที ไม่ต้องแตกไฟล์ ZIP):</strong><br/>
      1. กดปุ่ม <strong>"คัดลอกโค้ด src/App.tsx"</strong> ด้านล่าง<br/>
      2. เปิด GitHub ของคุณ ไปที่ไฟล์ <code>src/App.tsx</code> &rarr; กดรูปดินสอ (Edit) &rarr; ลบของเดิมแล้ววาง (Ctrl+V) &rarr; กด <strong>Commit changes...</strong><br/>
      3. รอ Render อัปเดตประมาณ 1-2 นาที หน้าเว็บ <code>oil-price-myfr.onrender.com</code> จะเปลี่ยนเป็น <strong>พฤศจิกายน (11) / 2026</strong> อัตโนมัติทันที!
    </div>
    <div class="btn-row">
      <button class="btn btn-blue" onclick="copyCode()" id="copyBtn">📋 คัดลอกโค้ด src/App.tsx (แนะนำ)</button>
      <a class="btn btn-primary" href="/api/download-zip" download="ptt-b10-oil-tracker.zip">📦 ดาวน์โหลดไฟล์ ZIP ทั้งโปรเจกต์</a>
      <a class="btn btn-outline" href="/api/download-app-tsx" download="App.tsx">⬇️ ดาวน์โหลดเฉพาะไฟล์ App.tsx</a>
    </div>
    <textarea id="codeBox" readonly>${appTsxContent.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</textarea>
  </div>
  <script>
    function copyCode() {
      const box = document.getElementById('codeBox');
      box.select();
      navigator.clipboard.writeText(box.value).then(() => {
        const btn = document.getElementById('copyBtn');
        btn.textContent = '✅ คัดลอก src/App.tsx เรียบร้อยแล้ว! นำไปวางใน GitHub ได้เลย';
        btn.style.background = '#059669';
      });
    }
  </script>
</body>
</html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  });


  // 2. Get Server-Side Schedule Config & Status
  app.get('/api/schedule-config', async (_req, res) => {
    await ensureCloudHydrated();
    const todayIso = getThailandTodayIso();
    const sentTodayLog = getSentLogForDate(todayIso);
    res.json({
      success: true,
      publicTunnelUrl: publicTunnelUrl || readSavedTunnelUrl(),
      cloudStoreConfigured: Boolean(getCloudStoreUrl()),
      smtpConfigured: isSmtpConfigured(),
      smtpUser: process.env.SMTP_USER?.trim() || '',
      smtpHost: process.env.SMTP_HOST?.trim() || 'smtp.gmail.com',
      serverTimeBangkok: `${todayIso} ${getThailandNowTime()}`,
      todayIsoBangkok: todayIso,
      sentToday: Boolean(sentTodayLog),
      sentTodayLog,
      config: scheduleStore,
    });
  });

  // 3. Update Server-Side Schedule Config (never removes existing recipients or sentDateLocks)
  app.post('/api/schedule-config', async (req, res) => {
    await ensureCloudHydrated();
    const body = req.body || {};

    let mergedRecipients = [...scheduleStore.recipients];
    if (body.replaceRecipients === true && Array.isArray(body.recipients)) {
      mergedRecipients = body.recipients
        .map((c: string) => String(c || '').trim())
        .filter((c: string) => c && c.toLowerCase() !== 'paragon.lg01@gmail.com');
    } else if (Array.isArray(body.recipients)) {
      const existingLower = new Set(mergedRecipients.map((e) => e.toLowerCase()));
      for (const candidate of body.recipients) {
        const clean = String(candidate || '').trim();
        if (
          clean &&
          clean.toLowerCase() !== 'paragon.lg01@gmail.com' &&
          !existingLower.has(clean.toLowerCase())
        ) {
          mergedRecipients.push(clean);
          existingLower.add(clean.toLowerCase());
        }
      }
    }

    // Merge sentLogs & sentDateLocks non-destructively so duplicate-prevention lock is never lost
    const rawCombinedLogs = [...scheduleStore.sentLogs];
    if (Array.isArray(body.sentLogs)) {
      for (const incomingLog of body.sentLogs) {
        if (incomingLog && incomingLog.isoDateBangkok) {
          rawCombinedLogs.push(incomingLog);
        }
      }
    }
    const mergedSentLogs = deduplicateAndSortSentLogs(rawCombinedLogs);
    const mergedDateLocks: Record<string, SentEmailLog> = {
      ...(scheduleStore.sentDateLocks || {}),
    };
    for (const log of mergedSentLogs) {
      if (log?.isoDateBangkok) {
        mergedDateLocks[log.isoDateBangkok] = log;
      }
    }

    const incomingUpdatedAt =
      typeof body.updatedAt === 'number' && body.updatedAt > 0 ? body.updatedAt : Date.now();
    const currentUpdatedAt = scheduleStore.updatedAt || 0;

    const normalizedScheduledDays: number[] | null = Array.isArray(body.scheduledDays)
      ? Array.from<number>(
          new Set<number>(
            body.scheduledDays
              .map((d: any) => Number(d))
              .filter((d: number) => Number.isInteger(d) && d >= 1 && d <= 31)
          )
        ).sort((a, b) => a - b)
      : null;

    const hasScheduleFields =
      typeof body.autoEnabled === 'boolean' ||
      typeof body.triggerMode === 'string' ||
      normalizedScheduledDays !== null ||
      typeof body.includeEndOfMonth === 'boolean' ||
      typeof body.scheduledTime === 'string' ||
      typeof body.customSubject === 'string';

    // Explicit user edits always take effect immediately (preventing browser/server clock skew issues).
    // Conditional initial hydration restores only apply if server has no newer state.
    const shouldApplyScheduleFields =
      body.isInitialRestore === true
        ? currentUpdatedAt === 0 || incomingUpdatedAt >= currentUpdatedAt
        : true;

    const nextUpdatedAt =
      hasScheduleFields && shouldApplyScheduleFields
        ? Math.max(currentUpdatedAt + 1, incomingUpdatedAt, Date.now())
        : currentUpdatedAt;

    scheduleStore = {
      ...scheduleStore,
      recipients: mergedRecipients,
      ...(shouldApplyScheduleFields && typeof body.autoEnabled === 'boolean'
        ? { autoEnabled: body.autoEnabled }
        : {}),
      ...(shouldApplyScheduleFields && typeof body.triggerMode === 'string'
        ? { triggerMode: body.triggerMode }
        : {}),
      ...(shouldApplyScheduleFields && normalizedScheduledDays !== null
        ? { scheduledDays: normalizedScheduledDays }
        : {}),
      ...(shouldApplyScheduleFields && typeof body.includeEndOfMonth === 'boolean'
        ? { includeEndOfMonth: body.includeEndOfMonth }
        : {}),
      ...(shouldApplyScheduleFields && typeof body.scheduledTime === 'string'
        ? { scheduledTime: body.scheduledTime }
        : {}),
      ...(shouldApplyScheduleFields && typeof body.defaultEvPrice === 'string'
        ? { defaultEvPrice: body.defaultEvPrice }
        : {}),
      ...(shouldApplyScheduleFields && typeof body.customSubject === 'string'
        ? { customSubject: body.customSubject }
        : {}),
      ...(body.updateOverrides === true &&
      body.customOverrides &&
      typeof body.customOverrides === 'object'
        ? { customOverrides: sanitizeOverridesNoFuture(body.customOverrides) }
        : {}),
      sentLogs: mergedSentLogs,
      sentDateLocks: mergedDateLocks,
      lastSentDateBangkok: mergedSentLogs.length > 0 ? mergedSentLogs[0].isoDateBangkok : scheduleStore.lastSentDateBangkok,
      updatedAt: nextUpdatedAt,
    };
    saveScheduleStore(scheduleStore);
    if (!body.fromRenderSync) {
      syncWithRenderProduction().catch(() => {});
    }

    const todayIso = getThailandTodayIso();
    const sentTodayLog = getSentLogForDate(todayIso);

    res.json({
      success: true,
      publicTunnelUrl: publicTunnelUrl || readSavedTunnelUrl(),
      smtpConfigured: isSmtpConfigured(),
      smtpUser: process.env.SMTP_USER?.trim() || '',
      todayIsoBangkok: todayIso,
      sentToday: Boolean(sentTodayLog),
      sentTodayLog,
      config: scheduleStore,
    });
  });

  // 3a. Real-Time Server-Sent Events (SSE) Stream for Multi-Device Synchronization
  app.get('/api/realtime-stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    sseClients.add(res);

    const todayIso = getThailandTodayIso();
    const sentTodayLog = getSentLogForDate(todayIso);
    const initialPayload = JSON.stringify({
      type: 'state:sync',
      publicTunnelUrl: publicTunnelUrl || readSavedTunnelUrl(),
      smtpConfigured: isSmtpConfigured(),
      smtpUser: process.env.SMTP_USER?.trim() || '',
      todayIsoBangkok: todayIso,
      sentToday: Boolean(sentTodayLog),
      sentTodayLog,
      connectedClients: sseClients.size,
      config: scheduleStore,
    });
    res.write(`data: ${initialPayload}\n\n`);

    const keepAlive = setInterval(() => {
      try {
        res.write(': keep-alive\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 15000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // 3a-2. Update Cell Overrides or Default EV Price Across All Devices in Real Time
  app.post('/api/cell-overrides', async (req, res) => {
    await ensureCloudHydrated();
    const body = req.body || {};
    if (body.customOverrides && typeof body.customOverrides === 'object') {
      scheduleStore = {
        ...scheduleStore,
        customOverrides: sanitizeOverridesNoFuture(body.customOverrides),
        updatedAt: Math.max((scheduleStore.updatedAt || 0) + 1, Date.now()),
      };
    }
    if (typeof body.defaultEvPrice === 'string') {
      scheduleStore = {
        ...scheduleStore,
        defaultEvPrice: body.defaultEvPrice,
        updatedAt: Math.max((scheduleStore.updatedAt || 0) + 1, Date.now()),
      };
    }
    saveScheduleStore(scheduleStore);
    res.json({
      success: true,
      config: scheduleStore,
    });
  });

  // 3b. Explicitly Add Recipient Email(s) (Permanent until explicitly deleted)
  app.post('/api/recipients/add', async (req, res) => {
    await ensureCloudHydrated();
    const incoming: string[] = Array.isArray(req.body?.emails)
      ? req.body.emails
      : typeof req.body?.email === 'string'
      ? [req.body.email]
      : [];

    const existingLower = new Set(scheduleStore.recipients.map((e) => e.toLowerCase()));
    const updated = [...scheduleStore.recipients];

    for (const raw of incoming) {
      const clean = String(raw || '').trim();
      if (clean && !existingLower.has(clean.toLowerCase())) {
        updated.push(clean);
        existingLower.add(clean.toLowerCase());
      }
    }

    scheduleStore = {
      ...scheduleStore,
      recipients: updated,
      updatedAt: Math.max((scheduleStore.updatedAt || 0) + 1, Date.now()),
    };
    saveScheduleStore(scheduleStore);
    syncWithRenderProduction().catch(() => {});

    res.json({
      success: true,
      recipients: scheduleStore.recipients,
      config: scheduleStore,
    });
  });

  // 3c. Explicitly Delete a Single Recipient Email (ONLY way an email is removed)
  app.post('/api/recipients/remove', async (req, res) => {
    await ensureCloudHydrated();
    const target = String(req.body?.email || '').trim().toLowerCase();
    if (!target) {
      res.status(400).json({ success: false, error: 'กรุณาระบุอีเมลที่ต้องการลบ' });
      return;
    }

    scheduleStore = {
      ...scheduleStore,
      recipients: scheduleStore.recipients.filter((e) => e.toLowerCase() !== target),
      updatedAt: Math.max((scheduleStore.updatedAt || 0) + 1, Date.now()),
    };
    saveScheduleStore(scheduleStore);

    res.json({
      success: true,
      recipients: scheduleStore.recipients,
      config: scheduleStore,
    });
  });

  // 4. Trigger Immediate Server-Side SMTP Send (Protected by Daily Duplicate Lock)
  app.post('/api/send-server-email', async (req, res) => {
    await ensureCloudHydrated();
    try {
      const year = req.body?.year ? Number(req.body.year) : undefined;
      const month = req.body?.month ? Number(req.body.month) : undefined;
      const force = req.body?.force === true;
      const log = await sendServerSmtpEmail('manual', year, month, force);
      syncWithRenderProduction().catch(() => {});
      res.json({
        success: true,
        log,
        sentToday: true,
        sentTodayLog: log,
        config: scheduleStore,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'ไม่สามารถส่งอีเมลผ่านเซิร์ฟเวอร์ SMTP ได้';
      res.status(400).json({
        success: false,
        error: message,
      });
    }
  });

  // 4b. Record Sent Email Log from Google Apps Script or External Sender
  app.post('/api/log-sent-email', async (req, res) => {
    await ensureCloudHydrated();
    const body = req.body || {};
    const todayIso = getThailandTodayIso();
    const isoDateBangkok = body.isoDateBangkok || todayIso;
    const logId = body.id || `gas_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const newLog: SentEmailLog = {
      id: logId,
      sentAt: body.sentAt || new Date().toISOString(),
      isoDateBangkok,
      recipients: Array.isArray(body.recipients) && body.recipients.length > 0 ? body.recipients : scheduleStore.recipients,
      subject: body.subject || scheduleStore.customSubject,
      b10Price: typeof body.b10Price === 'number' ? body.b10Price : 43.54,
      triggerType: body.triggerType || 'auto_scheduled_date',
      channel: (body.channel as any) || 'server_smtp',
      ...(typeof body.revision === 'number' && body.revision > 0 ? { revision: body.revision } : {}),
      ...(typeof body.previousPrice === 'number' ? { previousPrice: body.previousPrice } : {}),
      ...(typeof body.priceEffectiveAt === 'string' && body.priceEffectiveAt
        ? { priceEffectiveAt: body.priceEffectiveAt }
        : {}),
    };

    const existingLogs = scheduleStore.sentLogs || [];
    const updatedLogs = deduplicateAndSortSentLogs([newLog, ...existingLogs]);
    const updatedLocks = { ...(scheduleStore.sentDateLocks || {}), [isoDateBangkok]: newLog };
    scheduleStore = {
      ...scheduleStore,
      sentLogs: updatedLogs,
      sentDateLocks: updatedLocks,
      lastSentDateBangkok: updatedLogs[0]?.isoDateBangkok || isoDateBangkok,
      updatedAt: Math.max((scheduleStore.updatedAt || 0) + 1, Date.now()),
    };
    saveScheduleStore(scheduleStore);
    recordPermanentDateLock(isoDateBangkok, newLog);
    syncWithRenderProduction().catch(() => {});

    res.json({
      success: true,
      log: newLog,
      config: scheduleStore,
    });
  });

  // 5. External Cron / Google Apps Script Wake-Up & Check Endpoint
  app.get('/api/cron-wake', async (req, res) => {
    await ensureCloudHydrated();
    const checkRevision = req.query.checkRevision === '1' || req.query.checkRevision === 'true';
    await runBackgroundScheduleTick(checkRevision);
    const todayIso = getThailandTodayIso();
    const sentTodayLog = getSentLogForDate(todayIso);
    res.json({
      success: true,
      cloudStoreConfigured: Boolean(getCloudStoreUrl()),
      serverTimeBangkok: `${todayIso} ${getThailandNowTime()}`,
      sentToday: Boolean(sentTodayLog),
      latestRevision: Number(sentTodayLog?.revision || 0),
      latestB10Price: sentTodayLog?.b10Price ?? null,
      sentTodayLog,
    });
  });

  // Hydrate permanent Cloud Store on server boot (e.g. Render Free Tier cold start)
  ensureCloudHydrated().catch(() => {});

  // Background periodic schedule checker (ONLY checks during scheduled window, never immediately on boot)
  setInterval(() => {
    runBackgroundScheduleTick();
  }, 30000);

  // Two-Way Render Sync & Keep-Alive Guardian (pings Render every 2 minutes so Render never sleeps and both apps stay 100% in sync)
  syncWithRenderProduction().catch(() => {});
  setInterval(() => {
    syncWithRenderProduction().catch(() => {});
  }, 120000);

  // Ensure Public HTTPS Cloudflare Tunnel is running and monitored
  ensurePublicTunnel();
  setInterval(() => {
    const activeUrl = readSavedTunnelUrl();
    let isRunning = false;
    try {
      const pgrep = execSync('pgrep -f cloudflared || true', { encoding: 'utf-8' }).trim();
      if (pgrep) isRunning = true;
    } catch {}
    if (!isRunning || !activeUrl) {
      console.log('[Tunnel Watchdog] Restarting tunnel...');
      ensurePublicTunnel();
    }
  }, 30000);

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
    if (publicTunnelUrl) {
      console.log(`[Public URL] App is publicly accessible at: ${publicTunnelUrl}`);
    }
  });
}

startServer();
