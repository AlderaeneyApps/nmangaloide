import { ChangeDetectionStrategy, Component, DestroyRef, inject } from '@angular/core';
import { App } from '@capacitor/app';
import { IonButton, IonIcon, Platform } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { addIcons } from 'ionicons';
import { lockClosedOutline } from 'ionicons/icons';

import { AppLockService } from '../../services/app-lock.service';

/** Above all of Ionic's own back button handlers (dialogs and menus use up to 100). */
const LOCK_BACK_PRIORITY = 1000;

/** Covers the whole app while it's locked. */
@Component({
  selector: 'app-lock-screen',
  templateUrl: './lock-screen.component.html',
  styleUrls: ['./lock-screen.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IonButton, IonIcon, TranslocoPipe],
})
export class LockScreenComponent {
  protected readonly lock = inject(AppLockService);

  constructor() {
    addIcons({ lockClosedOutline });
    // Android: back leaves the app instead of navigating behind the lock screen.
    const back = inject(Platform).backButton.subscribeWithPriority(LOCK_BACK_PRIORITY, () => void App.minimizeApp());
    inject(DestroyRef).onDestroy(() => back.unsubscribe());
  }
}
