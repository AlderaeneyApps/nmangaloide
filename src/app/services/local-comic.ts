import { Directive, ElementRef, Injectable, OnDestroy, effect, inject, input, signal } from '@angular/core';
import { GalleryDetailResponse } from '../api';
import { ZipEntry } from '../native/cbz';
import { bytesToBase64 } from '../native/encoding';
import { mimeTypeOf } from '../native/download-folder';

/** Null reserves space while the image is pending. Undefined allows a remote fallback. */
export class LocalPage {
  private readonly source = signal<string | null | undefined>(null);
  readonly url = this.source.asReadonly();
  private started = false;

  constructor(private file: ZipEntry | null, private readonly fallback: () => void) {}

  async cover(): Promise<string | null> {
    const file = this.file;
    if (!file) return null;
    try {
      return `data:${mimeTypeOf(file.name)};base64,${bytesToBase64(await file.bytes())}`;
    } catch {
      return null;
    }
  }

  async load(): Promise<void> {
    if (this.started || !this.file) return;
    this.started = true;
    try {
      const bytes = await this.file.bytes();
      if (!this.file) return; // Released during inflation.
      const blob = new Blob([bytes as BlobPart], { type: mimeTypeOf(this.file.name) });
      this.source.set(URL.createObjectURL(blob));
      this.file = null;
    } catch {
      if (this.file) this.fail();
    }
  }

  fail(): void {
    this.dispose();
    this.source.set(undefined);
    this.fallback();
  }

  dispose(): void {
    this.file = null;
    const url = this.source();
    if (url) URL.revokeObjectURL(url);
    this.source.set(null);
  }
}

export interface LocalComic {
  details: GalleryDetailResponse | null;
  pages: Map<number, LocalPage>;
}

export interface ComicHandle {
  id: number;
  ready: Promise<LocalComic | null>;
  release(): void;
}

/** Share a single viewport observer across the entire page grid and reader. */
@Injectable({ providedIn: 'root' })
class NearbyPages implements OnDestroy {
  private readonly pages = new WeakMap<Element, LocalPage>();
  private readonly observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      this.observer?.unobserve(entry.target);
      void this.pages.get(entry.target)?.load();
    }
  }, { rootMargin: '1000px' });

  watch(element: Element, page: LocalPage): () => void {
    this.pages.set(element, page);
    if (this.observer) this.observer.observe(element);
    else void page.load();
    return () => {
      this.observer?.unobserve(element);
      this.pages.delete(element);
    };
  }

  ngOnDestroy(): void {
    this.observer?.disconnect();
  }
}

/** Observe the reserved page box, which exists even before its image has a URL. */
@Directive({ selector: '[appLocalPage]' })
export class LocalPageDirective {
  readonly appLocalPage = input<LocalPage>();

  constructor() {
    const nearby = inject(NearbyPages);
    const element = inject(ElementRef<HTMLElement>).nativeElement;
    effect((cleanup) => {
      const page = this.appLocalPage();
      if (page) cleanup(nearby.watch(element, page));
    });
  }
}
