import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PageShareService } from './page-share.service';

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Cache: 'CACHE' },
  Filesystem: { writeFile: () => undefined },
}));
vi.mock('@capacitor/share', () => ({ Share: { share: () => undefined } }));

describe('PageShareService', () => {
  let http: HttpTestingController;
  let service: PageShareService;
  const url = 'https://i.example/2.webp';

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    http = TestBed.inject(HttpTestingController);
    service = TestBed.inject(PageShareService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    http.verify();
  });

  it('passes a binary cache file to the native sheet', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const uri = 'file:///cache/42-2.webp';
    vi.spyOn(Filesystem, 'writeFile').mockResolvedValue({ uri });
    vi.spyOn(Share, 'share').mockResolvedValue({});
    const result = service.share(url, 42, 2);
    http.expectOne(url).flush(new Blob(['ABC'], { type: 'image/webp' }));
    await result;
    expect(Filesystem.writeFile).toHaveBeenCalledWith({ directory: Directory.Cache, path: '42-2.webp', data: 'QUJD' });
    expect(Share.share).toHaveBeenCalledWith({ files: [uri] });
  });

  it('shares the image file in browsers that support it', async () => {
    const share = vi.fn();
    vi.stubGlobal('navigator', { canShare: () => true, share });
    const result = service.share(url, 42, 2);
    http.expectOne(url).flush(new Blob(['ABC'], { type: 'image/webp' }));
    await result;
    expect(share).toHaveBeenCalledWith({
      files: [expect.objectContaining({ name: '42-2.webp', type: 'image/webp', size: 3 })],
    });
  });
});
