import { Component, OnDestroy, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import {
  IonButton,
  IonButtons,
  IonChip,
  IonContent,
  IonFab,
  IonFabButton,
  IonHeader,
  IonIcon,
  IonLabel,
  IonSpinner,
  IonText,
  IonTitle,
  IonToolbar,
  AlertController,
  NavController,
  ToastController,
} from '@ionic/angular';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import { addIcons } from 'ionicons';
import {
  alertCircleOutline,
  bookOutline,
  checkmarkCircle,
  documentsOutline,
  downloadOutline,
  heart,
  heartOutline,
  hourglassOutline,
  shareOutline,
  timeOutline,
} from 'ionicons/icons';

import { CdnService, GalleryDetailResponse, TAG_TYPES, TagResponse, TagType } from '../../api';
import { BackButtonComponent } from '../../components/back-button/back-button.component';
import { isCancelled } from '../../native/file-saver';
import { BACK_PARAM, SEARCH_PARAM } from '../../navigation';
import { DownloadService } from '../../services/download.service';
import { GalleryDetailsService } from '../../services/gallery-details.service';
import { FavoritesSyncService } from '../../services/favorites-sync.service';
import { SavedGalleriesService } from '../../services/saved-galleries.service';
import { buildGallerySearchQuery } from '../../services/tag-preferences.service';
import { MenuButtonComponent } from '../../components/menu-button/menu-button.component';

export interface TagGroup {
  type: TagType;
  tags: TagResponse[];
}

/** Order of the tag groups: who made it and what it's from first, then the rest. */
const GROUP_ORDER: readonly TagType[] = ['artist', 'group', 'parody', 'character', 'tag', 'language', 'category'];

/** A gallery's details: cover, titles, artists, groups, parodies, tags… and a button to read it. */
@Component({
  selector: 'app-gallery',
  templateUrl: './gallery.page.html',
  styleUrls: ['./gallery.page.scss'],
  imports: [
    RouterLink,
    IonHeader,
    IonToolbar,
    IonButtons,
    MenuButtonComponent,
    IonTitle,
    IonContent,
    IonButton,
    IonFab,
    IonFabButton,
    IonChip,
    IonIcon,
    IonLabel,
    IonSpinner,
    IonText,
    TranslocoPipe,
    BackButtonComponent,
  ],
})
export class GalleryPage implements OnDestroy {
  private readonly details = inject(GalleryDetailsService);
  private readonly cdn = inject(CdnService);
  private readonly router = inject(Router);
  private readonly transloco = inject(TranslocoService);
  private readonly navController = inject(NavController);
  private readonly toasts = inject(ToastController);
  private readonly saved = inject(SavedGalleriesService);
  private readonly favoritesSync = inject(FavoritesSyncService);
  private readonly downloads = inject(DownloadService);
  private readonly alerts = inject(AlertController);

  /** The gallery id, from the `gallery/:id` route. */
  readonly id = input.required<string>();

  protected readonly gallery = signal<GalleryDetailResponse | null>(null);
  /**
   * A downloaded gallery's pages, unpacked on the device by page number. Used for the
   * thumbnails, and kept while this page is open so the reader opens them at once.
   */
  private readonly localPages = signal<ReadonlyMap<number, string>>(new Map());
  /** The gallery whose unpacked pages this page is holding, if any. */
  private heldPages: number | null = null;
  /** Increases with every load, so a late answer for an earlier one is dropped. */
  private loads = 0;
  protected readonly loading = signal(true);
  protected readonly error = signal(false);

  protected readonly isFavorite = computed(() => this.saved.favoriteIds().has(Number(this.id())));
  protected readonly sharing = signal(false);
  protected readonly savingFavorite = signal(false);

  /** 'downloaded', 'queued', 'downloading', 'failed' or null (not downloaded). */
  protected readonly downloadState = computed(() => this.downloads.stateOf(Number(this.id())));

  /** A saved cover (favorite or download) works offline; otherwise it comes from the CDN. */
  protected readonly coverUrl = computed(() => {
    const id = Number(this.id());
    const saved =
      this.saved.favorites().find((gallery) => gallery.id === id)?.cover_base64 ??
      this.downloads.downloaded().find((gallery) => gallery.id === id)?.cover_base64;
    return saved || this.cdn.thumbnailUrl(this.gallery()?.cover.path);
  });
  protected readonly coverRatio = computed(() => {
    const cover = this.gallery()?.cover;
    return cover && cover.width > 0 && cover.height > 0 ? `${cover.width} / ${cover.height}` : '2 / 3';
  });

  /** The gallery's tags, grouped by type in GROUP_ORDER and sorted by name. */
  protected readonly tagGroups = computed<TagGroup[]>(() => {
    const tags = this.gallery()?.tags ?? [];
    const order = [...GROUP_ORDER, ...TAG_TYPES.filter((type) => !GROUP_ORDER.includes(type))];
    return order
      .map((type) => ({
        type,
        tags: tags
          .filter((tag) => tag.type === type)
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
      }))
      .filter((group) => group.tags.length > 0);
  });

  protected readonly uploadDate = computed(() => {
    const seconds = this.gallery()?.upload_date;
    if (!seconds) {
      return '';
    }
    return new Intl.DateTimeFormat(this.transloco.getActiveLang(), { dateStyle: 'medium' }).format(
      new Date(seconds * 1000),
    );
  });

  /** Every page as a small thumbnail (from the CDN's thumbnail servers, not the full-size images). */
  protected readonly pageThumbnails = computed(() =>
    [...(this.gallery()?.pages ?? [])].sort((a, b) => a.number - b.number).map((page) => ({
      number: page.number,
      url: this.localPages().get(page.number) ?? this.cdn.thumbnailUrl(page.thumbnail),
      /** Tapping a thumbnail opens the reader on that page. */
      params: { ...this.readerParams(), page: page.number },
      ratio:
        page.thumbnail_width > 0 && page.thumbnail_height > 0
          ? `${page.thumbnail_width} / ${page.thumbnail_height}`
          : '2 / 3',
    })),
  );

  /** The reader link comes back here. */
  protected readonly readerParams = computed(() => ({ [BACK_PARAM]: this.router.url }));

  constructor() {
    addIcons({
      alertCircleOutline,
      bookOutline,
      checkmarkCircle,
      documentsOutline,
      downloadOutline,
      heart,
      heartOutline,
      hourglassOutline,
      shareOutline,
      timeOutline,
    });
    this.saved.load().catch(() => undefined);
    this.downloads.init().catch(() => undefined);
    effect(() => {
      void this.load(Number(this.id()));
    });
    // Once downloaded (now, or when its download finishes), the pages come from the device.
    effect(() => {
      const id = Number(this.id());
      const downloaded = this.downloadState() === 'downloaded';
      untracked(() => this.holdPages(downloaded ? id : null));
    });
  }

  /** The unpacked pages are temporary: deleted on leaving (unless the reader still uses them). */
  ngOnDestroy(): void {
    this.holdPages(null);
  }

  private holdPages(id: number | null): void {
    if (this.heldPages === id) {
      return;
    }
    if (this.heldPages !== null) {
      void this.downloads.releasePages(this.heldPages);
    }
    this.heldPages = id;
    this.localPages.set(new Map());
    if (id !== null) {
      this.downloads
        .getPages(id)
        .then((pages) => {
          if (this.heldPages === id) {
            this.localPages.set(pages);
          }
        })
        .catch(() => undefined);
    }
  }

  /** A page that can't be shown from the device (e.g. its file was deleted) falls back to the CDN. */
  protected onThumbnailError(number: number): void {
    if (this.localPages().has(number)) {
      const pages = new Map(this.localPages());
      pages.delete(number);
      this.localPages.set(pages);
    }
  }

  /** Queues the gallery's pages for download in the background. */
  protected async startDownload(): Promise<void> {
    const gallery = this.gallery();
    if (!gallery) {
      return;
    }
    try {
      await this.downloads.init().catch(() => undefined);
      if (!this.downloads.folderReady() && !(await this.askForFolder())) {
        return;
      }
      await this.downloads.download(gallery);
      await this.toast('GALLERY.DOWNLOAD_STARTED', 'success');
    } catch {
      await this.toast('GALLERY.DOWNLOAD_ERROR', 'danger');
    }
  }

  /** On Android, downloads need a folder: explains, then shows the folder picker. Resolves with whether one was chosen. */
  private async askForFolder(): Promise<boolean> {
    const alert = await this.alerts.create({
      header: this.transloco.translate('GALLERY.CHOOSE_FOLDER_TITLE'),
      message: this.transloco.translate('GALLERY.CHOOSE_FOLDER_MESSAGE'),
      buttons: [
        { text: this.transloco.translate('GALLERY.CANCEL'), role: 'cancel' },
        { text: this.transloco.translate('GALLERY.CHOOSE_FOLDER'), role: 'confirm' },
      ],
    });
    await alert.present();
    const { role } = await alert.onDidDismiss();
    if (role !== 'confirm') {
      return false;
    }
    try {
      await this.downloads.chooseFolder();
      return true;
    } catch (error) {
      if (!isCancelled(error)) {
        await this.toast('SETTINGS.DOWNLOAD_FOLDER_ERROR', 'danger');
      }
      return false;
    }
  }

  protected async shareDownload(): Promise<void> {
    if (this.sharing() || this.downloadState() !== 'downloaded') {
      return;
    }
    this.sharing.set(true);
    try {
      await this.downloads.shareCbz(Number(this.id()));
    } catch (error) {
      if (!isCancelled(error)) {
        await this.toast('GALLERY.SHARE_CBZ_ERROR', 'danger');
      }
    } finally {
      this.sharing.set(false);
    }
  }

  protected showDownloads(): void {
    void this.navController.navigateForward('/downloading');
  }

  protected retryDownload(): void {
    void this.downloads.retry(Number(this.id()));
  }

  /** Asks, then deletes the downloaded pages' folder (the gallery stays if it's a favorite). */
  protected async deleteDownload(): Promise<void> {
    const alert = await this.alerts.create({
      header: this.transloco.translate('GALLERY.DELETE_DOWNLOAD_TITLE'),
      message: this.transloco.translate('GALLERY.DELETE_DOWNLOAD_MESSAGE'),
      buttons: [
        { text: this.transloco.translate('GALLERY.CANCEL'), role: 'cancel' },
        { text: this.transloco.translate('GALLERY.DELETE'), role: 'destructive' },
      ],
    });
    await alert.present();
    const { role } = await alert.onDidDismiss();
    if (role === 'destructive') {
      await this.downloads.remove(Number(this.id()));
    }
  }

  private async toast(key: string, color: 'success' | 'danger'): Promise<void> {
    const toast = await this.toasts.create({ message: this.transloco.translate(key), duration: 3000, color });
    await toast.present();
  }

  /**
   * Adds the gallery to the favorites (saving its details and cover on the device), or
   * removes it; either way the account gets the same change queued.
   */
  protected async toggleFavorite(): Promise<void> {
    const gallery = this.gallery();
    if (!gallery || this.savingFavorite()) {
      return;
    }
    this.savingFavorite.set(true);
    try {
      const favorite = await this.saved.toggleFavorite(gallery);
      // Make the same change on the nhentai account (in the background, when an API key is set).
      void (favorite ? this.favoritesSync.addToAccount(gallery.id) : this.favoritesSync.removeFromAccount(gallery.id));
    } catch {
      await this.toast('GALLERY.FAVORITE_ERROR', 'danger');
    } finally {
      this.savingFavorite.set(false);
    }
  }

  /** Goes back to the home page, searching for galleries with this one tag, artist, group… */
  protected searchFor(tag: TagResponse): void {
    const query = buildGallerySearchQuery([{ type: tag.type, name: tag.name, state: 'enabled' }]);
    void this.navController.navigateRoot(['/'], { queryParams: { [SEARCH_PARAM]: query } });
  }

  async load(id: number = Number(this.id())): Promise<void> {
    const load = ++this.loads;
    this.loading.set(true);
    this.error.set(false);
    try {
      const [gallery] = await Promise.all([this.details.get(id), this.cdn.load().catch(() => undefined)]);
      if (load === this.loads) {
        this.gallery.set(gallery);
      }
    } catch {
      if (load === this.loads) {
        this.gallery.set(null);
        this.error.set(true);
      }
    } finally {
      if (load === this.loads) {
        this.loading.set(false);
      }
    }
  }
}
