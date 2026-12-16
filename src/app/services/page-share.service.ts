import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { firstValueFrom } from 'rxjs';

import { mimeTypeOf } from '../native/download-folder';
import { blobToDataUrl, stripDataUrl } from '../native/encoding';

@Injectable({ providedIn: 'root' })
export class PageShareService {
  private readonly http = inject(HttpClient);

  async share(url: string, gallery: number, page: number): Promise<void> {
    const native = Capacitor.isNativePlatform();
    const remote = !native && /^https?:\/\//i.test(url);
    let blob: Blob;
    try {
      blob = await firstValueFrom(this.http.get(url, { responseType: 'blob' }));
    } catch (error) {
      // A browser may display a cross-origin image but deny access to its bytes.
      if (remote && navigator.share && error instanceof HttpErrorResponse && error.status === 0) {
        return navigator.share({ url });
      }
      throw error;
    }

    const type = blob.type.startsWith('image/') ? blob.type : mimeTypeOf(url.split(/[?#]/)[0]);
    const extension = /^image\/(jpeg|png|gif|webp|avif)$/i.exec(type)?.[1];
    if (!extension || !blob.size) {
      throw new Error('Invalid page image');
    }
    const name = `${gallery}-${page}.${extension === 'jpeg' ? 'jpg' : extension}`;
    if (native) {
      // The receiving app can still be reading the cache file after the sheet closes.
      const { uri } = await Filesystem.writeFile({
        path: name,
        directory: Directory.Cache,
        data: stripDataUrl(await blobToDataUrl(blob)),
      });
      await Share.share({ files: [uri] });
      return;
    }

    const files = [new File([blob], name, { type })];
    if (navigator.canShare?.({ files })) {
      return navigator.share({ files });
    }
    if (remote && navigator.share) {
      return navigator.share({ url });
    }
    throw new Error('Image sharing is unavailable');
  }
}
