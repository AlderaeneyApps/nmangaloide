import { Injectable, inject, signal } from '@angular/core';

import { ApiKeyService } from '../api/api-key.service';
import { DatabaseService } from '../sql-services/database.service';

/** How the reader shows a gallery: all pages in one vertical scroll, or one page at a time. */
export type ReaderMode = 'scroll' | 'paged';
export const READER_MODES: readonly ReaderMode[] = ['scroll', 'paged'];
export const DEFAULT_READER_MODE: ReaderMode = 'scroll';

/**
 * Which way taps turn pages in paged mode. 'rtl': the right side goes forward and the
 * left side goes back. 'ltr': mirrored, the left side goes forward and the right side goes back.
 */
export type PageDirection = 'rtl' | 'ltr';
export const PAGE_DIRECTIONS: readonly PageDirection[] = ['rtl', 'ltr'];
export const DEFAULT_PAGE_DIRECTION: PageDirection = 'rtl';

/** The app's colours: follow the phone, always light, always dark, or dark on pure black. */
export type AppTheme = 'system' | 'light' | 'dark' | 'oled';
export const APP_THEMES: readonly AppTheme[] = ['system', 'light', 'dark', 'oled'];
export const DEFAULT_THEME: AppTheme = 'system';

const REMEMBER_POSITION_KEY = 'remember_reading_position';
const READER_MODE_KEY = 'reader_mode';
const PAGE_DIRECTION_KEY = 'page_direction';
const THEME_KEY = 'theme';
const API_KEY_KEY = 'api_key';

interface SettingRow {
  key: string;
  value: string;
}

/** App settings kept in the `app_settings` SQLite table (one row per setting). */
@Injectable({ providedIn: 'root' })
export class AppSettingsService {
  private readonly db = inject(DatabaseService);
  private readonly apiKeys = inject(ApiKeyService);
  private readonly _rememberReadingPosition = signal(true);
  private readonly _readerMode = signal<ReaderMode>(DEFAULT_READER_MODE);
  private readonly _pageDirection = signal<PageDirection>(DEFAULT_PAGE_DIRECTION);
  private readonly _theme = signal<AppTheme>(DEFAULT_THEME);
  private loading: Promise<void> | null = null;

  readonly rememberReadingPosition = this._rememberReadingPosition.asReadonly();
  readonly readerMode = this._readerMode.asReadonly();
  readonly pageDirection = this._pageDirection.asReadonly();
  readonly theme = this._theme.asReadonly();
  /** The nhentai API key, sent by the API interceptor as the `Authorization` header. */
  readonly apiKey = this.apiKeys.key;

  /** Reads the settings from the database (once; later calls reuse the result). */
  load(): Promise<void> {
    this.loading ??= this.db.query<SettingRow>('SELECT key, value FROM app_settings').then(
      (rows) => {
        const settings = new Map(rows.map((row) => [row.key, row.value]));
        this._rememberReadingPosition.set(settings.get(REMEMBER_POSITION_KEY) !== 'false');
        const mode = settings.get(READER_MODE_KEY);
        this._readerMode.set(isReaderMode(mode) ? mode : DEFAULT_READER_MODE);
        const direction = settings.get(PAGE_DIRECTION_KEY);
        this._pageDirection.set(isPageDirection(direction) ? direction : DEFAULT_PAGE_DIRECTION);
        const theme = settings.get(THEME_KEY);
        this._theme.set(isTheme(theme) ? theme : DEFAULT_THEME);
        this.apiKeys.set(settings.get(API_KEY_KEY) ?? null);
      },
      (error) => {
        this.loading = null;
        throw error;
      },
    );
    return this.loading;
  }

  /** Re-reads the settings, e.g. after a backup was imported. */
  reload(): Promise<void> {
    this.loading = null;
    return this.load();
  }

  async setRememberReadingPosition(enabled: boolean): Promise<void> {
    await this.setValue(REMEMBER_POSITION_KEY, String(enabled));
    this._rememberReadingPosition.set(enabled);
  }

  async setReaderMode(mode: ReaderMode): Promise<void> {
    if (!isReaderMode(mode)) {
      throw new Error(`Unknown reader mode: ${mode}`);
    }
    await this.setValue(READER_MODE_KEY, mode);
    this._readerMode.set(mode);
  }

  async setPageDirection(direction: PageDirection): Promise<void> {
    if (!isPageDirection(direction)) {
      throw new Error(`Unknown page direction: ${direction}`);
    }
    await this.setValue(PAGE_DIRECTION_KEY, direction);
    this._pageDirection.set(direction);
  }

  async setTheme(theme: AppTheme): Promise<void> {
    if (!isTheme(theme)) {
      throw new Error(`Unknown theme: ${theme}`);
    }
    await this.setValue(THEME_KEY, theme);
    this._theme.set(theme);
  }

  /** Saves the API key; an empty value removes it, so requests go out without `Authorization`. */
  async setApiKey(key: string | null): Promise<void> {
    const trimmed = key?.trim() ?? '';
    await this.setValue(API_KEY_KEY, trimmed);
    this.apiKeys.set(trimmed);
  }

  /**
   * One raw `app_settings` value, or null when it isn't saved. For settings owned by
   * other services (e.g. the favorites sync's last-synced list), which don't need a signal.
   */
  async getValue(key: string): Promise<string | null> {
    const rows = await this.db.query<SettingRow>('SELECT key, value FROM app_settings WHERE key = ?', [key]);
    return rows.find((row) => row.key === key)?.value ?? null;
  }

  /** Saves one raw `app_settings` value, replacing the previous one. */
  setValue(key: string, value: string): Promise<void> {
    return this.db.run(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value, Date.now()],
    );
  }
}

function isReaderMode(value: unknown): value is ReaderMode {
  return READER_MODES.includes(value as ReaderMode);
}

function isPageDirection(value: unknown): value is PageDirection {
  return PAGE_DIRECTIONS.includes(value as PageDirection);
}

function isTheme(value: unknown): value is AppTheme {
  return APP_THEMES.includes(value as AppTheme);
}
