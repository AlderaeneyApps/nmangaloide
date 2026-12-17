import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { CdnService, GalleryDetailResponse } from '../api';
import { DownloadService } from './download.service';
import { GalleryDetailsService } from './gallery-details.service';
import { ComicHandle, LocalPage } from './local-comic';

/** Scoped to a single detail or reader view. The archive itself is shared. */
@Injectable()
export class ComicViewService implements OnDestroy {
  private readonly downloads = inject(DownloadService);
  private readonly details = inject(GalleryDetailsService);
  private readonly cdn = inject(CdnService);
  private held?: ComicHandle;
  readonly pages = signal<ReadonlyMap<number, LocalPage>>(new Map());

  async load(id: number): Promise<GalleryDetailResponse> {
    const handle = this.downloads.openComic(id);
    this.held?.release();
    this.held = handle;
    const comic = await handle.ready;
    if (this.held !== handle) throw new Error('View closed');
    const pages = comic?.pages ?? new Map<number, LocalPage>();
    this.pages.set(pages);
    if (!pages.size) this.loadCdn();
    const gallery = comic?.details ?? await this.details.get(id);
    if (pages.size && gallery.pages.some((page) => !pages.has(page.number))) this.loadCdn();
    return gallery;
  }

  clearLocalPages(): void {
    this.held?.release();
    this.held = undefined;
    this.pages.set(new Map());
    this.loadCdn();
  }

  private loadCdn(): void {
    void this.cdn.load().catch(() => undefined);
  }

  ngOnDestroy(): void {
    this.held?.release();
    this.held = undefined;
  }
}
