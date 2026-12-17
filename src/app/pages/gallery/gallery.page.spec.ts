import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router } from '@angular/router';
import { AlertController, NavController, ToastController } from '@ionic/angular';

import { GalleryDetailResponse, PageInfo, TagResponse } from '../../api';
import { BackButtonComponent } from '../../components/back-button/back-button.component';
import { getTranslocoTestingModule } from '../../testing/transloco-testing';
import { GalleryPage } from './gallery.page';
import { FakeDatabase, provideFakeDatabase } from '../../testing/fake-database';
import { ZipWriter, concat } from '../../native/cbz';
import { bytesToBase64 } from '../../native/encoding';
import { DOWNLOAD_SLEEP } from '../../services/download.service';
import {
  FakeAppFiles,
  FakeDownloadStorage,
  FakePreferences,
  TEST_FOLDER,
  provideFakeDownloads,
} from '../../testing/fake-download-storage';

import { ApiKeyService } from '../../api/api-key.service';
import { FAVORITES_SYNC_INTERVAL } from '../../services/favorites-sync.service';
import { describe, beforeEach, it, expect, afterEach, vi, beforeAll, afterAll } from 'vitest';

const API = 'https://nhentai.net/api/v2';

function tag(id: number, name: string, type: string): TagResponse {
  return { id, name, slug: name, type, url: `/${type}/${name}/`, count: id };
}

function page(number: number): PageInfo {
  return {
    number,
    path: `galleries/100/${number}.webp`,
    width: 1000,
    height: 1400,
    thumbnail: `galleries/100/${number}t.webp`,
    thumbnail_width: 200,
    thumbnail_height: 280,
  };
}

const GALLERY: GalleryDetailResponse = {
  id: 42,
  media_id: '100',
  title: { english: 'An English title', japanese: '日本語のタイトル', pretty: 'Pretty title' },
  cover: { path: 'galleries/100/cover.webp', width: 350, height: 500 },
  thumbnail: { path: 'galleries/100/thumb.webp', width: 250, height: 350 },
  scanlator: '',
  upload_date: 1700000000,
  tags: [
    tag(1, 'yuri', 'tag'),
    tag(2, 'full color', 'tag'),
    tag(3, 'someone', 'artist'),
    tag(4, 'a circle', 'group'),
    tag(5, 'original', 'parody'),
    tag(6, 'english', 'language'),
  ],
  num_pages: 3,
  num_favorites: 123,
  // Deliberately out of order: pages are shown sorted by number.
  pages: [page(2), page(1), page(3)],
};

/** Whether the next page starts with a download folder (set before beforeEach runs). */
let folderChosen = true;

describe('GalleryPage', () => {
  let db: FakeDatabase;
  let storage: FakeDownloadStorage;
  let preferences: FakePreferences;
  let appFiles: FakeAppFiles;
  let fixture: ComponentFixture<GalleryPage>;
  let http: HttpTestingController;
  let navigateRoot: ReturnType<typeof vi.fn>;
  let navigateForward: ReturnType<typeof vi.fn>;
  let toastCreate: ReturnType<typeof vi.fn>;
  let alertCreate: ReturnType<typeof vi.fn>;
  let alertRole: string;

  async function settle() {
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  }

  beforeEach(async () => {
    db = new FakeDatabase();
    storage = new FakeDownloadStorage();
    preferences = new FakePreferences();
    appFiles = new FakeAppFiles();
    navigateRoot = vi.fn().mockResolvedValue(true);
    navigateForward = vi.fn().mockResolvedValue(true);
    toastCreate = vi.fn().mockResolvedValue({ present: vi.fn().mockResolvedValue(undefined) });
    alertRole = 'cancel';
    alertCreate = vi.fn().mockImplementation(async () => ({
      present: vi.fn().mockResolvedValue(undefined),
      onDidDismiss: vi.fn().mockImplementation(async () => ({ role: alertRole })),
    }));
    await TestBed.configureTestingModule({
      imports: [GalleryPage, getTranslocoTestingModule()],
      providers: [
        provideRouter([{ path: '**', children: [] }]),
        provideFakeDatabase(db),
        provideFakeDownloads(storage, preferences, folderChosen, appFiles),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: NavController, useValue: { navigateRoot, navigateForward } },
        { provide: ToastController, useValue: { create: toastCreate } },
        { provide: AlertController, useValue: { create: alertCreate } },
        { provide: DOWNLOAD_SLEEP, useValue: async () => undefined },
        { provide: FAVORITES_SYNC_INTERVAL, useValue: 0 },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    await TestBed.inject(Router).navigateByUrl('/gallery/42');
    fixture = TestBed.createComponent(GalleryPage);
    fixture.componentRef.setInput('id', '42');
    fixture.detectChanges();
    await settle();
  });

  afterEach(() => http.verify());

  function flush(gallery: GalleryDetailResponse = GALLERY) {
    http.expectOne(`${API}/galleries/42`).flush(gallery);
    http.expectOne(`${API}/cdn`).flush({ thumb_servers: ['https://t.example'], image_servers: ['https://i.example'] });
  }

  const el = () => fixture.nativeElement as HTMLElement;

  it('shows the cover, titles and facts', async () => {
    flush();
    await settle();

    expect(el().querySelector('ion-title')?.textContent).toContain('Pretty title');
    expect(el().querySelector('.english')?.textContent).toBe('An English title');
    expect(el().querySelector('.japanese')?.textContent).toBe('日本語のタイトル');
    expect(el().querySelector('.cover img')?.getAttribute('src')).toBe('https://t.example/galleries/100/cover.webp');
    const facts = el().querySelector('.facts')!.textContent!;
    expect(facts).toContain('3 pages');
    expect(facts).toContain('123 favorites');
    expect(facts).toContain('Uploaded');
    expect(facts).toContain('#42');
  });

  it('groups the tags: artists, groups and parodies first', async () => {
    flush();
    await settle();

    const groups = [...el().querySelectorAll('.tag-group')].map((section) => ({
      heading: section.querySelector('h2')?.textContent,
      tags: [...section.querySelectorAll('ion-label')].map((label) => label.textContent),
    }));
    expect(groups).toEqual([
      { heading: 'Artists', tags: ['someone'] },
      { heading: 'Groups', tags: ['a circle'] },
      { heading: 'Parodies', tags: ['original'] },
      { heading: 'Tags', tags: ['full color', 'yuri'] },
      { heading: 'Languages', tags: ['english'] },
    ]);
  });

  it('links to the reader from a floating button, coming back to this page', async () => {
    flush();
    await settle();

    // A floating button pinned to the bottom-right corner, outside the scrolling content.
    const fab = el().querySelector('ion-fab') as HTMLIonFabElement;
    expect(fab.getAttribute('slot')).toBe('fixed');
    expect(fab.vertical).toBe('bottom');
    expect(fab.horizontal).toBe('end');
    const read = fab.querySelector('ion-fab-button.read') as HTMLElement;
    // ion-fab-button moves the label onto the native link it renders.
    expect(read.shadowRoot!.querySelector('a.button-native')!.getAttribute('aria-label')).toBe('Read');
    read.click();
    await settle();
    expect(TestBed.inject(Router).url).toBe('/gallery/42/read?from=%2Fgallery%2F42');
  });

  it('opens a copied CBZ with its own metadata and never renders remote thumbnails', async () => {
    flush();
    await settle();
    const zip = new ZipWriter();
    const metadata = new TextEncoder().encode(JSON.stringify({ ...GALLERY, id: 7 }));
    storage.seed(TEST_FOLDER.uri, '7.CBZ', bytesToBase64(concat([
      zip.add('gallery.json', metadata),
      ...[1, 2, 3].map((n) => zip.add(`00${n}.webp`, new Uint8Array([n]))),
      zip.finish(),
    ])));
    const read = storage.readBytes.bind(storage);
    let resume!: () => void;
    const pending = new Promise<void>((resolve) => resume = resolve);
    vi.spyOn(storage, 'readBytes').mockImplementation(async (...args) => {
      await pending;
      return read(...args);
    });
    fixture.componentRef.setInput('id', '7');
    fixture.detectChanges();
    await settle();
    expect(el().querySelectorAll('.page-grid img')).toHaveLength(0);
    resume();
    await settle();
    const images = [...el().querySelectorAll<HTMLImageElement>('.page-grid img, .cover img')];
    expect(images).toHaveLength(4);
    expect(images.every((img) => img.src.startsWith('blob:'))).toBe(true);
    http.expectNone(() => true);
  });

  it('shows every page as a CDN thumbnail after the details, opening the reader on that page', async () => {
    flush();
    await settle();

    const thumbs = [...el().querySelectorAll<HTMLAnchorElement>('.page-grid a.page-thumb')];
    // In page order, from the thumbnail servers (not the full-size images).
    expect(thumbs.map((a) => a.querySelector('img')?.getAttribute('src'))).toEqual([
      'https://t.example/galleries/100/1t.webp',
      'https://t.example/galleries/100/2t.webp',
      'https://t.example/galleries/100/3t.webp',
    ]);
    expect(thumbs[0].getAttribute('aria-label')).toBe('Page 1');
    expect(thumbs[0].style.aspectRatio).toBe('200 / 280');
    // After the tags, before the space kept free for the Read button.
    const lastTags = el().querySelectorAll('.tag-group');
    const grid = el().querySelector('.page-grid')!;
    expect(lastTags[lastTags.length - 1].compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(grid.nextElementSibling?.classList.contains('fab-spacer')).toBe(true);

    thumbs[1].click();
    await settle();
    expect(TestBed.inject(Router).url).toBe('/gallery/42/read?from=%2Fgallery%2F42&page=2');
  });

  it('goes to the home page searching for a tapped artist, group or tag', async () => {
    flush();
    await settle();

    const chip = (type: string) => el().querySelector(`.tag-group[data-type="${type}"] ion-chip`) as HTMLElement;
    expect(chip('artist').getAttribute('aria-label')).toBe('Show galleries with someone');

    chip('artist').click();
    expect(navigateRoot).toHaveBeenLastCalledWith(['/'], { queryParams: { q: 'artist:"someone"' } });

    chip('group').click();
    expect(navigateRoot).toHaveBeenLastCalledWith(['/'], { queryParams: { q: 'group:"a circle"' } });

    chip('tag').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(navigateRoot).toHaveBeenLastCalledWith(['/'], { queryParams: { q: 'tag:"full color"' } });
  });

  it('drops a late answer for an earlier gallery', async () => {
    flush();
    await settle();
    const page = fixture.componentInstance;
    const late = page.load(7);
    await settle();
    await page.load(42);
    http.expectOne(`${API}/galleries/7`).flush({ ...GALLERY, id: 7, title: { ...GALLERY.title, pretty: 'Other' } });
    await late;
    await settle();
    expect(el().querySelector('ion-title')?.textContent).toContain('Pretty title');
  });

  it('shows an error with retry', async () => {
    http.expectOne(`${API}/galleries/42`).flush('boom', { status: 500, statusText: 'Server Error' });
    http.expectOne(`${API}/cdn`).flush({ thumb_servers: [], image_servers: [] });
    await settle();
    expect(el().textContent).toContain('Could not load this gallery.');

    (el().querySelector('.state ion-button') as HTMLElement).click();
    await settle();
    http.expectOne(`${API}/galleries/42`).flush(GALLERY);
    await settle();
    expect(el().querySelector('.english')?.textContent).toBe('An English title');
  });

  it('goes back to the previous page, or the home page when opened directly', async () => {
    flush();
    await settle();
    const back = fixture.debugElement.query(By.directive(BackButtonComponent)).componentInstance as BackButtonComponent;
    expect(back.target()).toBe('previous');
    expect(back.fallback()).toBe('/');
  });

  describe('favorite button', () => {
    const heart = () => el().querySelector('ion-toolbar [data-action="favorite"]') as HTMLIonButtonElement;
    /** ion-button moves its aria-label onto the native button it renders. */
    const label = () => heart().shadowRoot?.querySelector('button')?.getAttribute('aria-label') ?? heart().getAttribute('aria-label');

    async function answerCover() {
      await settle();
      http.expectOne('https://t.example/galleries/100/cover.webp').flush(new Blob(['img'], { type: 'image/webp' }));
      await settle();
    }

    it('sits on the right of the header and starts as "add"', async () => {
      flush();
      await settle();
      expect(heart().closest('ion-buttons')?.getAttribute('slot')).toBe('end');
      expect(heart().dataset['state']).toBe('off');
      expect(label()).toBe('Add to favorites');
      expect(heart().querySelector('ion-icon')?.getAttribute('name')).toBe('heart-outline');
    });

    it('saves the gallery with its cover in the database, and removes it again', async () => {
      flush();
      await settle();

      heart().click();
      await answerCover();
      // Converting the cover to base64 is asynchronous; wait for the row to be written.
      await vi.waitFor(() => expect(db.saved.get(42)).toBeDefined());
      await settle();
      expect(db.saved.get(42)).toMatchObject({ is_favorite: 1, title_english: 'An English title' });
      expect(db.saved.get(42)!['cover_base64']).toContain('data:image/webp;base64,');
      expect(heart().dataset['state']).toBe('on');
      expect(label()).toBe('Remove from favorites');
      expect(heart().querySelector('ion-icon')?.getAttribute('name')).toBe('heart');

      heart().click();
      await settle();
      expect(db.saved.has(42)).toBe(false);
      expect(heart().dataset['state']).toBe('off');
      expect(label()).toBe('Add to favorites');
    });

    it('makes the same change on the account when an API key is set', async () => {
      TestBed.inject(ApiKeyService).set('secret');
      flush();
      await settle();

      heart().click();
      await answerCover();
      await vi.waitFor(() => expect(db.saved.get(42)).toBeDefined());
      await vi.waitFor(() => http.expectOne({ method: 'POST', url: `${API}/galleries/42/favorite` }).flush({ favorited: true }));

      heart().click();
      await settle();
      expect(db.saved.has(42)).toBe(false);
      await vi.waitFor(() => http.expectOne({ method: 'DELETE', url: `${API}/galleries/42/favorite` }).flush({}));
    });

    it('does not touch the account without an API key', async () => {
      flush();
      await settle();
      heart().click();
      await answerCover();
      await vi.waitFor(() => expect(db.saved.get(42)).toBeDefined());
      await settle();
      http.expectNone({ method: 'POST', url: `${API}/galleries/42/favorite` });
    });

    it('shows a favorite from the database without calling the API', async () => {
      // A fresh page for a gallery that is already a favorite.
      flush();
      await settle();
      db.seedSaved({ id: 7, details_json: JSON.stringify({ ...GALLERY, id: 7 }), cover_base64: 'data:image/webp;base64,AAA' });
      const other = TestBed.createComponent(GalleryPage);
      other.componentRef.setInput('id', '7');
      other.detectChanges();
      await new Promise((resolve) => setTimeout(resolve));
      other.detectChanges();
      http.expectNone(`${API}/galleries/7`);
      expect(other.nativeElement.querySelector('.english')?.textContent).toBe('An English title');
    });
  });
  describe('download button', () => {
    const button = () => el().querySelector('ion-toolbar [data-action="download"]') as HTMLIonButtonElement;
    const icon = () => button().querySelector('ion-icon')?.getAttribute('name');
    const image = () => new Blob(['img'], { type: 'image/webp' });

    async function startDownload() {
      flush();
      await settle();
      button().click();
      await settle();
      http.expectOne('https://t.example/galleries/100/cover.webp').flush(image());
      await vi.waitFor(() => expect(db.saved.get(42)?.['download_status']).toBe('queued'));
      await settle();
    }

    async function answerPage(number: number) {
      await vi.waitFor(() => {
        const requests = http.match(`https://i.example/galleries/100/${number}.webp`);
        if (!requests.length) throw new Error('waiting');
        requests.forEach((r) => r.flush(image()));
      });
    }

    it('sits just left of the favorite button', async () => {
      flush();
      await settle();
      const buttons = [...el().querySelectorAll('ion-toolbar ion-buttons[slot="end"] > ion-button')] as HTMLElement[];
      expect(buttons.map((b) => b.dataset['action'])).toEqual(['download', 'favorite']);
      expect(button().dataset['state']).toBe('none');
      expect(icon()).toBe('download-outline');
    });

    it('queues the download without making it a favorite, and shows it as downloading', async () => {
      await startDownload();
      expect(db.saved.get(42)).toMatchObject({ is_favorite: 0, title_english: 'An English title' });
      expect(db.saved.get(42)!['cover_base64']).toContain('data:image/webp;base64,');
      expect(toastCreate).toHaveBeenCalledWith(expect.objectContaining({ message: 'Download started. Follow it in Downloading.', color: 'success' }));
      expect(button().dataset['state']).toBe('active');
      expect(el().querySelector('[data-action="share"]')).toBeNull();
      expect((el().querySelector('[data-action="favorite"]') as HTMLElement).dataset['state']).toBe('off');

      button().click();
      expect(navigateForward).toHaveBeenCalledWith('/downloading');

      for (const n of [1, 2, 3]) await answerPage(n);
      await vi.waitFor(() => expect(db.saved.get(42)?.['is_downloaded']).toBe(1));
      await settle();
      expect(button().dataset['state']).toBe('downloaded');
      expect(icon()).toBe('checkmark-circle');
      expect([...storage.files.keys()]).toEqual([`${TEST_FOLDER.uri}/42.cbz`]);
      const buttons = [...el().querySelectorAll('ion-toolbar ion-buttons[slot="end"] > ion-button')] as HTMLElement[];
      expect(buttons.map((b) => b.dataset['action'])).toEqual(['share', 'download', 'favorite']);
      buttons[0].click();
      buttons[0].click();
      await settle();
      expect(storage.shared).toEqual([`${TEST_FOLDER.uri}/42.cbz`]);
    });

    it('shows a downloaded gallery\'s thumbnails from the device, keeping them until leaving', async () => {
      await startDownload();
      for (const n of [1, 2, 3]) await answerPage(n);
      await vi.waitFor(() => expect(db.saved.get(42)?.['is_downloaded']).toBe(1));
      const thumbs = () => [...el().querySelectorAll('.page-grid img')].map((img) => img.getAttribute('src'));
      await vi.waitFor(async () => {
        await settle();
        expect(thumbs()).toEqual([expect.stringMatching(/^blob:/), expect.stringMatching(/^blob:/), expect.stringMatching(/^blob:/)]);
      });
      expect(appFiles.keys('reader')).toEqual([]);
      const revoke = vi.spyOn(URL, 'revokeObjectURL');

      // A page that fails to load from the device falls back to the CDN.
      el().querySelector('.page-grid img')!.dispatchEvent(new Event('error'));
      fixture.detectChanges();
      expect(thumbs()[0]).toBe('https://t.example/galleries/100/1t.webp');

      fixture.destroy();
      await vi.waitFor(() => expect(revoke).toHaveBeenCalled());
      revoke.mockRestore();
    });

    it('asks before deleting a download', async () => {
      await startDownload();
      for (const n of [1, 2, 3]) await answerPage(n);
      await vi.waitFor(() => expect(db.saved.get(42)?.['is_downloaded']).toBe(1));
      await settle();

      button().click();
      await settle();
      expect(alertCreate).toHaveBeenCalledWith(expect.objectContaining({ header: 'Delete download?' }));
      expect(db.saved.has(42)).toBe(true);

      alertRole = 'destructive';
      button().click();
      await vi.waitFor(() => expect(db.saved.has(42)).toBe(false));
      expect(storage.files.size).toBe(0);
      await settle();
      expect(button().dataset['state']).toBe('none');
    });
      describe('on Android without a download folder', () => {
      beforeAll(() => (folderChosen = false));
      afterAll(() => (folderChosen = true));

      it('asks for a folder before the first download, then starts it', async () => {
        flush();
        await settle();
        alertRole = 'confirm';
        button().click();
        await settle();
        expect(alertCreate).toHaveBeenCalledWith(expect.objectContaining({ header: 'Where should downloads go?' }));
        await vi.waitFor(() => expect(storage.picks).toHaveLength(1));
        await settle();
        http.expectOne('https://t.example/galleries/100/cover.webp').flush(image());
        await vi.waitFor(() => expect(db.saved.get(42)?.['download_status']).toBe('queued'));
        expect(JSON.parse(preferences.values.get('download_folder')!)).toEqual(TEST_FOLDER);
        for (const n of [1, 2, 3]) await answerPage(n);
        await vi.waitFor(() => expect(db.saved.get(42)?.['is_downloaded']).toBe(1));
      });

      it('does nothing when the user cancels', async () => {
        flush();
        await settle();
        alertRole = 'cancel';
        button().click();
        await settle();
        expect(storage.picks).toHaveLength(0);
        expect(db.saved.has(42)).toBe(false);
        expect(toastCreate).not.toHaveBeenCalled();
      });
    });
  });
});
