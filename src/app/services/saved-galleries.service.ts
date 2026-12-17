import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { CdnService, GalleryDetailResponse, GalleryListItem, TagResponse } from '../api';
import { blobToDataUrl } from '../native/encoding';
import { DatabaseService } from '../sql-services/database.service';
import { GalleryLanguage, isFlagLanguage, languageOfDetails } from './gallery-language.service';

/**
 * A row of the `saved_galleries` table, without the large columns
 * (`details_json`, `downloaded_files`), which are read only when needed.
 */
export interface SavedGallery {
  id: number;
  media_id: string;
  title_english: string;
  title_japanese: string | null;
  title_pretty: string;
  num_pages: number;
  num_favorites: number;
  upload_date: number;
  cover_path: string | null;
  cover_width: number;
  cover_height: number;
  /** The cover as a `data:` URL, so it shows without the network. */
  cover_base64: string | null;
  is_favorite: number;
  favorited_at: number | null;
  is_downloaded: number;
  downloaded_at: number | null;
  /** 'japanese', 'chinese' or 'english' (shown as a flag), '' for other languages. */
  language: string | null;
  tags_json: string | null;
}

/** A saved gallery's language for the card's flag, or null. */
export function flagLanguageOf(saved: Pick<SavedGallery, 'language'>): GalleryLanguage | null {
  return isFlagLanguage(saved.language) ? saved.language : null;
}

export const SUMMARY_COLUMNS = [
  'id',
  'media_id',
  'title_english',
  'title_japanese',
  'title_pretty',
  'num_pages',
  'num_favorites',
  'upload_date',
  'cover_path',
  'cover_width',
  'cover_height',
  'cover_base64',
  'is_favorite',
  'favorited_at',
  'is_downloaded',
  'downloaded_at',
  'language',
  'tags_json',
].join(', ');

export type SavedTag = Pick<TagResponse, 'id' | 'type' | 'name'>;

function tagsJson(gallery: GalleryDetailResponse): string {
  return JSON.stringify((gallery.tags ?? []).map(({ id, type, name }) => ({ id, type, name })));
}

/** The summary columns of a gallery about to be saved (not a favorite or download yet). */
export function summaryOf(gallery: GalleryDetailResponse, cover: string | null): SavedGallery {
  return {
    id: gallery.id,
    media_id: gallery.media_id,
    title_english: gallery.title.english,
    title_japanese: gallery.title.japanese ?? null,
    title_pretty: gallery.title.pretty,
    num_pages: gallery.num_pages,
    num_favorites: gallery.num_favorites,
    upload_date: gallery.upload_date,
    cover_path: gallery.cover.path,
    cover_width: gallery.cover.width,
    cover_height: gallery.cover.height,
    cover_base64: cover,
    is_favorite: 0,
    favorited_at: null,
    is_downloaded: 0,
    downloaded_at: null,
    language: languageOfDetails(gallery) ?? '',
    tags_json: tagsJson(gallery),
  };
}

/** A saved gallery as the gallery card expects it (the cover comes from `cover_base64`). */
export function toGalleryListItem(saved: SavedGallery): GalleryListItem {
  return {
    id: saved.id,
    media_id: saved.media_id,
    english_title: saved.title_english || saved.title_pretty,
    japanese_title: saved.title_japanese,
    thumbnail: saved.cover_path ?? '',
    thumbnail_width: saved.cover_width,
    thumbnail_height: saved.cover_height,
    num_pages: saved.num_pages,
    num_favorites: saved.num_favorites,
    tag_ids: [],
    blacklisted: false,
  };
}

/** What the Favorites and Downloaded grids show for a saved gallery: the card, its saved cover and flag. */
export interface SavedCardItem {
  gallery: GalleryListItem;
  cover: string | null;
  language: GalleryLanguage | null;
}

export function toCardItem(saved: SavedGallery): SavedCardItem {
  return { gallery: toGalleryListItem(saved), cover: saved.cover_base64, language: flagLanguageOf(saved) };
}

/**
 * Galleries kept on the device, in the `saved_galleries` SQLite table:
 * favorites now, downloads later (the table already has columns for them).
 */
@Injectable({ providedIn: 'root' })
export class SavedGalleriesService {
  private readonly db = inject(DatabaseService);
  private readonly http = inject(HttpClient);
  private readonly cdn = inject(CdnService);

  private readonly _favorites = signal<SavedGallery[]>([]);
  private filling: Promise<void> | null = null;
  private loading: Promise<void> | null = null;
  private writes: Promise<unknown> = Promise.resolve();

  /** Favorites, most recently added first. */
  readonly favorites = this._favorites.asReadonly();
  readonly favoriteIds = computed(() => new Set(this._favorites().map((gallery) => gallery.id)));

  /** Reads the favorites from the database (once; later calls reuse the result). */
  load(): Promise<void> {
    this.loading ??= this.fillSummaries()
      .catch(() => undefined)
      .then(() =>
        this.db.query<SavedGallery>(
          `SELECT ${SUMMARY_COLUMNS} FROM saved_galleries WHERE is_favorite = 1 ORDER BY favorited_at DESC`,
        ),
      )
      .then(
        (rows) => this._favorites.set(rows),
        (error) => {
          this.loading = null;
          throw error;
        },
      );
    return this.loading;
  }

  /** Re-reads the favorites, e.g. after a backup was imported. */
  reload(): Promise<void> {
    this.loading = null;
    return this.load();
  }

  isFavorite(id: number): boolean {
    return this.favoriteIds().has(id);
  }

  /** Backfill older rows once using the details already on the device. */
  fillSummaries(): Promise<void> {
    // Downloads and favorites both start this migration during startup.
    this.filling ??= this.backfill().finally(() => this.filling = null);
    return this.filling;
  }

  private async backfill(): Promise<void> {
    const rows = await this.db.query<{ id: number; details_json: string }>(
      'SELECT id, details_json FROM saved_galleries WHERE language IS NULL OR tags_json IS NULL',
    );
    const updates: unknown[][] = [];
    for (const row of rows) {
      let language = '';
      let tags = '[]';
      try {
        const gallery = JSON.parse(row.details_json) as GalleryDetailResponse;
        language = languageOfDetails(gallery) ?? '';
        tags = tagsJson(gallery);
      } catch {
        // Keep galleries with unreadable details visible without filters.
      }
      updates.push([language, tags, row.id]);
      if (updates.length === 100) await this.saveSummaries(updates.splice(0));
    }
    if (updates.length) await this.saveSummaries(updates);
  }

  private saveSummaries(rows: unknown[][]): Promise<void> {
    return this.db.runBatch(
      'UPDATE saved_galleries SET language = COALESCE(language, ?), tags_json = COALESCE(tags_json, ?) WHERE id = ?',
      rows,
    );
  }

  /** Only favorites and completed downloads keep a position. Wait for any pending reader save. */
  async readingPosition(id: number): Promise<number | null> {
    await this.writes;
    const [row] = await this.db.query<{ reading_position: number }>(
      'SELECT reading_position FROM saved_galleries WHERE id = ? AND (is_favorite = 1 OR is_downloaded = 1)',
      [id],
    );
    return row?.reading_position ?? null;
  }

  saveReadingPosition(id: number, position: number): Promise<void> {
    return this.enqueue(() => this.db.run(
      'UPDATE saved_galleries SET reading_position = ? WHERE id = ? AND (is_favorite = 1 OR is_downloaded = 1)',
      [position, id],
    ));
  }

  /** The full details saved with a gallery, or null when it isn't saved. */
  async getDetails(id: number): Promise<GalleryDetailResponse | null> {
    const [row] = await this.db.query<{ details_json: string }>(
      'SELECT details_json FROM saved_galleries WHERE id = ?',
      [id],
    );
    if (!row) {
      return null;
    }
    try {
      return JSON.parse(row.details_json) as GalleryDetailResponse;
    } catch {
      return null;
    }
  }

  /** Adds or removes the gallery from the favorites. Resolves with whether it's a favorite now. */
  toggleFavorite(gallery: GalleryDetailResponse): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load();
      if (this.isFavorite(gallery.id)) {
        await this.writeRemove(gallery.id);
        return false;
      }
      await this.writeAdd(gallery);
      return true;
    });
  }

  addFavorite(gallery: GalleryDetailResponse, checkCurrent?: () => void): Promise<void> {
    return this.enqueue(() => this.writeAdd(gallery, checkCurrent));
  }

  removeFavorite(id: number): Promise<void> {
    return this.enqueue(() => this.writeRemove(id));
  }

  /**
   * Saves the gallery's details and its cover (as base64) on the device, without
   * changing whether it's a favorite or downloaded. Shared by favorites and downloads.
   * Reuse existing artwork. Passing a local cover (including null) skips network access.
   */
  async saveGallery(gallery: GalleryDetailResponse, localCover?: string | null): Promise<string | null> {
    const cover = localCover === undefined ? await this.resolveCover(gallery) : localCover;
    await this.db.run(
      `INSERT INTO saved_galleries (
         id, media_id, title_english, title_japanese, title_pretty, num_pages, num_favorites, upload_date,
         details_json, cover_path, cover_width, cover_height, cover_base64, language, tags_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         media_id = excluded.media_id, title_english = excluded.title_english,
         title_japanese = excluded.title_japanese, title_pretty = excluded.title_pretty,
         num_pages = excluded.num_pages, num_favorites = excluded.num_favorites,
         upload_date = excluded.upload_date, details_json = excluded.details_json,
         cover_path = excluded.cover_path, cover_width = excluded.cover_width, cover_height = excluded.cover_height,
         cover_base64 = COALESCE(excluded.cover_base64, saved_galleries.cover_base64),
         language = excluded.language, tags_json = excluded.tags_json, updated_at = excluded.updated_at`,
      [
        gallery.id,
        gallery.media_id,
        gallery.title.english,
        gallery.title.japanese ?? null,
        gallery.title.pretty,
        gallery.num_pages,
        gallery.num_favorites,
        gallery.upload_date,
        JSON.stringify(gallery),
        gallery.cover.path,
        gallery.cover.width,
        gallery.cover.height,
        cover,
        languageOfDetails(gallery) ?? '',
        tagsJson(gallery),
        Date.now(),
      ],
    );
    return cover ?? (await this.savedCover(gallery.id));
  }

  private async resolveCover(gallery: GalleryDetailResponse): Promise<string | null> {
    return (await this.savedCover(gallery.id)) ?? this.downloadCover(gallery.cover.path);
  }

  /** The cover kept in the database for a saved gallery, if any. */
  private async savedCover(id: number): Promise<string | null> {
    const [row] = await this.db.query<{ cover_base64: string | null }>(
      'SELECT cover_base64 FROM saved_galleries WHERE id = ?',
      [id],
    );
    return row?.cover_base64 ?? null;
  }

  private async writeAdd(gallery: GalleryDetailResponse, checkCurrent?: () => void): Promise<void> {
    checkCurrent?.();
    const artwork = await this.resolveCover(gallery);
    checkCurrent?.();
    const cover = await this.saveGallery(gallery, artwork);
    checkCurrent?.();
    const now = Date.now();
    await this.db.run('UPDATE saved_galleries SET is_favorite = 1, favorited_at = ?, updated_at = ? WHERE id = ?', [
      now,
      now,
      gallery.id,
    ]);
    const saved: SavedGallery = {
      ...summaryOf(gallery, cover),
      is_favorite: 1,
      favorited_at: now,
    };
    this._favorites.update((current) => [saved, ...current.filter((item) => item.id !== gallery.id)]);
  }

  /** Clears the favorite flag; the row is deleted unless the gallery is (being) downloaded. */
  private async writeRemove(id: number): Promise<void> {
    await this.db.run(
      'DELETE FROM saved_galleries WHERE id = ? AND is_downloaded = 0 AND download_status IS NULL',
      [id],
    );
    await this.db.run(
      'UPDATE saved_galleries SET is_favorite = 0, favorited_at = NULL, updated_at = ? WHERE id = ?',
      [Date.now(), id],
    );
    this._favorites.update((current) => current.filter((item) => item.id !== id));
  }

  /** The cover as a `data:` URL, or null if it can't be fetched (the card then uses the CDN). */
  private async downloadCover(path: string): Promise<string | null> {
    try {
      await this.cdn.load();
      const url = this.cdn.thumbnailUrl(path);
      if (!url) {
        return null;
      }
      const blob = await firstValueFrom(this.http.get(url, { responseType: 'blob' }));
      return await blobToDataUrl(blob);
    } catch {
      return null;
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.writes.then(work);
    this.writes = result.catch(() => undefined);
    return result;
  }
}
