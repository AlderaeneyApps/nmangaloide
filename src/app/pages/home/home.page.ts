import { Component, DestroyRef, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import {
  InfiniteScrollCustomEvent,
  IonButton,
  IonChip,
  IonIcon,
  IonLabel,
  IonButtons,
  IonContent,
  IonHeader,
  IonInfiniteScroll,
  IonInfiniteScrollContent,
  IonItem,
  IonList,
  IonPopover,
  IonRefresher,
  IonRefresherContent,
  IonRouterLink,
  IonRouterLinkWithHref,
  IonSearchbar,
  IonSpinner,
  IonText,
  IonTitle,
  IonToolbar,
  NavController,
  Platform,
  RefresherCustomEvent,
} from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { addIcons } from 'ionicons';
import { checkmark, closeCircle, pricetagsOutline, search, swapVertical } from 'ionicons/icons';
import { firstValueFrom } from 'rxjs';

import {
  CdnService,
  GalleriesService,
  GalleryListItem,
  GallerySort,
  PaginatedGalleryListItemResponse,
  SearchService,
} from '../../api';
import { GalleryCardComponent } from '../../components/gallery-card/gallery-card.component';
import { BACK_PARAM, SEARCH_PARAM, parseSingleFilter } from '../../navigation';
import { GallerySortService } from '../../services/gallery-sort.service';
import { HARDWARE_BACK_PRIORITY } from '../../services/hardware-back.service';
import { TagPreferencesService } from '../../services/tag-preferences.service';
import { unseenItems } from '../../pagination';
import { MenuButtonComponent } from '../../components/menu-button/menu-button.component';

const PER_PAGE = 25;
/** The plain gallery list can't be sorted, so a sorted list with no search uses a search matching everything. */
const MATCH_ALL_QUERY = 'pages:>0';
/** How many pages one scroll to the bottom may fetch while they only repeat galleries already shown. */
const MAX_PAGES_PER_LOAD = 3;

@Component({
  selector: 'app-home',
  templateUrl: './home.page.html',
  styleUrls: ['./home.page.scss'],
  imports: [
    RouterLink,
    IonRouterLink,
    IonRouterLinkWithHref,
    IonHeader,
    IonToolbar,
    IonButtons,
    MenuButtonComponent,
    IonTitle,
    IonContent,
    IonRefresher,
    IonRefresherContent,
    IonSearchbar,
    IonInfiniteScroll,
    IonInfiniteScrollContent,
    IonSpinner,
    IonText,
    IonButton,
    IonChip,
    IonIcon,
    IonLabel,
    IonList,
    IonItem,
    IonPopover,
    TranslocoPipe,
    GalleryCardComponent,
  ],
})
export class HomePage {
  private readonly galleriesService = inject(GalleriesService);
  private readonly searchService = inject(SearchService);
  private readonly cdn = inject(CdnService);
  private readonly router = inject(Router);
  private readonly navController = inject(NavController);
  private readonly tagPreferences = inject(TagPreferencesService);
  private readonly gallerySort = inject(GallerySortService);

  protected readonly sortAnchor = signal<Event | null>(null);
  protected readonly sortOptions: readonly GallerySort[] = [
    'date',
    'popular-today',
    'popular-week',
    'popular-month',
    'popular',
  ];
  /** The order of the results, whatever is being searched. */
  protected readonly sort = this.gallerySort.sort;

  /** Optional gallery search from the `q` query parameter, e.g. `artist:"someone"`. */
  readonly q = input<string | undefined>(undefined);

  /** The search from the `q` query parameter (a gallery's tag or artist). */
  protected readonly routeQuery = computed(() => this.q()?.trim() ?? '');
  /** The search field in the header is shown. */
  protected readonly searchOpen = signal(false);
  /** What's typed in the search field. */
  protected readonly searchText = signal('');
  /** The search sent from the header (with Enter); '' when there's none. */
  protected readonly textQuery = signal('');
  /**
   * The search the list shows: one typed in the header wins over a `q` search,
   * which wins over the tags saved on the Tags page (see loadFirstPage).
   */
  protected readonly query = computed(() => this.textQuery() || this.routeQuery());
  /** The `q` search as a type + name, when it's a single filter (shown as a chip). */
  protected readonly filter = computed(() => parseSingleFilter(this.routeQuery()));

  private readonly content = viewChild.required(IonContent);
  private readonly searchbar = viewChild(IonSearchbar);

  /** True while the list is filtered by the tags saved on the Tags page (no `q` search). */
  protected readonly usingSavedTags = signal(false);
  protected readonly savedTagCount = computed(() => this.tagPreferences.preferences().length);
  /** Any filter is applied: a `q` search or the saved tags. */
  protected readonly filtered = computed(() => !!this.query() || this.usingSavedTags());

  protected readonly galleries = signal<GalleryListItem[]>([]);
  protected readonly loading = signal(false);
  protected readonly error = signal(false);
  protected readonly hasMore = signal(false);
  /** Gallery pages come back here, search included. */
  protected readonly backParams = computed(() => {
    const query = this.query();
    const url = this.router.serializeUrl(
      this.router.createUrlTree(['/'], { queryParams: query ? { [SEARCH_PARAM]: query } : {} }),
    );
    return { [BACK_PARAM]: url };
  });

  private readonly seen = new Set<number>();
  private page = 0;
  /** A next page is being loaded (see loadMore). */
  private loadingMore = false;
  /** The search the list was last loaded for ('' = newest galleries); null before the first load. */
  private loadedQuery: string | null = null;
  /** Increases with every new load, so a late response for an older search is dropped. */
  private generation = 0;

  constructor() {
    addIcons({ checkmark, closeCircle, pricetagsOutline, search, swapVertical });
    effect(() => {
      this.query();
      this.sort();
      untracked(() => void this.loadFirstPage());
    });
    // A new `q` search (a tag tapped in a gallery) replaces a typed one.
    let previousRouteQuery: string | null = null;
    effect(() => {
      const routeQuery = this.routeQuery();
      if (previousRouteQuery !== null && routeQuery !== previousRouteQuery) {
        untracked(() => this.closeSearch());
      }
      previousRouteQuery = routeQuery;
    });
    // Android's back button closes the search field first (only while this page is shown).
    const subscription = inject(Platform).backButton.subscribeWithPriority(HARDWARE_BACK_PRIORITY + 1, (next) => {
      if (this.searchOpen() && this.router.url.split(/[?#]/)[0] === '/') {
        this.closeSearch();
      } else {
        next();
      }
    });
    inject(DestroyRef).onDestroy(() => subscription.unsubscribe());
  }

  protected setSort(sort: GallerySort): void {
    this.sort.set(sort);
  }

  /** The loupe: shows the search field (focused), or hides and clears it, going back to the previous search. */
  protected toggleSearch(): void {
    if (this.searchOpen()) {
      this.closeSearch();
    } else {
      this.searchOpen.set(true);
      setTimeout(() => this.focusField());
    }
  }

  protected onSearchInput(event: Event): void {
    this.searchText.set(String((event as CustomEvent<{ value?: string | null }>).detail.value ?? ''));
  }

  /** Enter in the search field: searches for the text (an empty field goes back to the previous search). */
  protected submitSearch(): void {
    this.textQuery.set(this.searchText().trim());
    // Hide the on-screen keyboard to show the results.
    this.blurField();
  }

  private focusField(): void {
    try {
      void this.searchbar()?.setFocus()?.catch(() => undefined);
    } catch {
      // The field isn't ready (e.g. already closed again).
    }
  }

  private blurField(): void {
    try {
      void this.searchbar()
        ?.getInputElement()
        ?.then((input) => input.blur())
        .catch(() => undefined);
    } catch {
      // Nothing to blur.
    }
  }

  private closeSearch(): void {
    this.searchOpen.set(false);
    this.clearHeaderSearch();
  }

  protected clearHeaderSearch(): void {
    this.searchText.set('');
    this.textQuery.set('');
  }

  /**
   * Coming back to the page (e.g. from the Tags page): reload if the saved tags
   * changed the search meanwhile. Changes aren't reloaded live, so toggling tags
   * doesn't fire a request per tap.
   */
  ionViewWillEnter(): void {
    if (this.loadedQuery !== null && !this.query() && this.savedTagsQuery() !== this.loadedQuery) {
      void this.content().scrollToTop(0);
      void this.loadFirstPage();
    }
  }

  /** Loads (or reloads) the first page: the search results, or the newest galleries. */
  async loadFirstPage(): Promise<void> {
    const generation = ++this.generation;
    this.seen.clear();
    this.page = 0;
    this.loadingMore = false;
    this.hasMore.set(false);
    this.error.set(false);
    this.loading.set(true);
    this.galleries.set([]);
    // A typed or `q` search wins; otherwise filter by the saved tags.
    let query = this.query();
    if (!query) {
      await this.tagPreferences.load().catch(() => undefined);
      if (generation !== this.generation) {
        return;
      }
      query = this.savedTagsQuery();
    }
    this.usingSavedTags.set(!this.query() && !!query);
    this.loadedQuery = query;
    try {
      // Cards react to CDN configuration as soon as it arrives.
      void this.cdn.load().catch(() => undefined);
      const response = await this.fetchPage(query, 1);
      if (generation !== this.generation) {
        return;
      }
      this.apply(response, 1);
      this.galleries.set(unseenItems(response.result, this.seen));
    } catch {
      if (generation === this.generation) {
        this.galleries.set([]);
        this.hasMore.set(false);
        this.error.set(true);
      }
    } finally {
      if (generation === this.generation) {
        this.loading.set(false);
      }
    }
  }

  /** Back to the newest galleries. */
  protected clearSearch(): void {
    void this.navController.navigateRoot(['/']);
  }

  protected async loadMore(event: InfiniteScrollCustomEvent): Promise<void> {
    // The first page is still loading (the list was just emptied, which can
    // scroll to the bottom), or another page is already on its way.
    if (!this.hasMore() || this.loading() || this.loadingMore) {
      await event.target.complete();
      return;
    }
    const generation = this.generation;
    this.loadingMore = true;
    try {
      // Galleries uploaded since the last page push the results down, so the
      // next page can repeat ones already shown (all of them, after a while
      // away reading). Those are skipped, moving on to further pages if needed.
      for (let attempt = 0; attempt < MAX_PAGES_PER_LOAD; attempt++) {
        const page = this.page + 1;
        const response = await this.fetchPage(this.loadedQuery ?? '', page);
        if (generation !== this.generation) {
          return;
        }
        this.apply(response, page);
        const fresh = unseenItems(response.result, this.seen);
        if (fresh.length > 0) {
          this.galleries.update((current) => [...current, ...fresh]);
          return;
        }
        if (!this.hasMore()) {
          return;
        }
      }
    } catch {
      // Keep what's already shown; scrolling again retries the same page.
    } finally {
      if (generation === this.generation) {
        this.loadingMore = false;
      }
      await event.target.complete();
    }
  }

  protected async refresh(event: RefresherCustomEvent): Promise<void> {
    await this.loadFirstPage();
    await event.target.complete();
  }

  private savedTagsQuery(): string {
    return this.tagPreferences.searchQuery();
  }

  private fetchPage(query: string, page: number): Promise<PaginatedGalleryListItemResponse> {
    const sort = this.sort();
    return firstValueFrom(
      query || sort !== 'date'
        ? this.searchService.search(query || MATCH_ALL_QUERY, sort, page)
        : this.galleriesService.list(page, PER_PAGE),
    );
  }

  private apply(response: PaginatedGalleryListItemResponse, page: number): void {
    this.page = page;
    this.hasMore.set(page < response.num_pages && response.result.length > 0);
  }
}
