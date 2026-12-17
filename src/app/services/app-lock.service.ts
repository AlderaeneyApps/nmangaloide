import { Injectable, inject, signal } from '@angular/core';
import { TranslocoService } from '@jsverse/transloco';
import { firstValueFrom } from 'rxjs';

import { APP_PRESENCE, AppPresence, BIOMETRICS, BiometricsResult } from '../native/biometrics';
import { DEVICE_PREFERENCES } from '../native/download-folder';

const APP_LOCK_KEY = 'biometric_lock';

/** What came of turning the lock on. */
export type EnableLockResult = BiometricsResult | 'unavailable';

/**
 * Locks the app behind the device's biometrics, if the user turned it on: when it's opened,
 * and whenever it comes back from the app switcher or the background.
 *
 * The setting belongs to the device, not to the database: it must not travel in backups.
 */
@Injectable({ providedIn: 'root' })
export class AppLockService {
  private readonly biometrics = inject(BIOMETRICS);
  private readonly presence = inject(APP_PRESENCE);
  private readonly preferences = inject(DEVICE_PREFERENCES);
  private readonly transloco = inject(TranslocoService);

  private readonly _enabled = signal(false);
  private readonly _locked = signal(false);
  private readonly _prompting = signal(false);
  /** Whether to show the prompt by itself; once per lock, so cancelling it doesn't bring it back. */
  private promptDue = false;
  private active = true;
  private askingDeviceCredential = false;

  /** Biometrics only exist in the Android and iOS apps. */
  readonly supported = this.biometrics.supported;
  readonly enabled = this._enabled.asReadonly();
  /** While true, the lock screen covers the app. */
  readonly locked = this._locked.asReadonly();
  readonly prompting = this._prompting.asReadonly();

  /** Reads the setting and locks the app. Awaited before the first render, so nothing shows before. */
  async load(): Promise<void> {
    if (!this.supported) {
      return;
    }
    try {
      this._enabled.set((await this.preferences.get(APP_LOCK_KEY)) === '1');
    } catch (error) {
      // Not locked: most users don't use the lock, and may have no way to unlock it.
      console.error('Could not read the biometric lock setting', error);
    }
    this.lock();
    this.presence.listen((presence) => this.onPresence(presence));
  }

  /** Shows the first prompt. Called once the app's language is set, as the prompt is translated. */
  async start(): Promise<void> {
    if (!this._locked()) {
      return;
    }
    // If it isn't in front yet, the prompt waits for the `returned` event.
    this.active = await this.presence.isActive().catch(() => true);
    await this.promptIfDue();
  }

  /** Asks for the biometrics, which unlock the app. */
  async unlock(): Promise<void> {
    if (!this._locked() || this._prompting()) {
      return;
    }
    this.promptDue = false;
    this._prompting.set(true);
    let result: BiometricsResult;
    try {
      result = await this.authenticateToUnlock();
    } catch (error) {
      console.error('Could not ask for the biometrics', error);
      result = 'failed';
    }
    this._prompting.set(false);
    // An app background event during biometrics invalidates the old prompt.
    if (result === 'ok' && !this.promptDue) {
      this._locked.set(false);
    } else {
      // The prompt closes if the app is left meanwhile (Android calls that cancelled by the user):
      // ask again if it's already back. Otherwise nothing is due, and the user taps the button.
      await this.promptIfDue();
    }
  }

  /** Turns the lock on, once the biometrics are shown to work. Rejects if it can't be saved. */
  async enable(): Promise<EnableLockResult> {
    if (!(await this.biometrics.status()).available) {
      return 'unavailable';
    }
    const result = await this.prompt(false);
    if (result === 'ok') {
      await this.preferences.set(APP_LOCK_KEY, '1');
      this._enabled.set(true);
    }
    return result;
  }

  /** Turns the lock off. Rejects if it can't be saved. */
  async disable(): Promise<void> {
    await this.preferences.remove(APP_LOCK_KEY);
    this._enabled.set(false);
    this.promptDue = false;
    this._locked.set(false);
  }

  private onPresence(presence: AppPresence): void {
    this.active = presence === 'returned';
    if (this.active) {
      void this.promptIfDue();
    } else if (!this._prompting()) {
      this.lock();
    } else if (presence === 'background' && !this.askingDeviceCredential) {
      // The prompt itself makes the app `left`, but this time the user went away. The PIN screen of
      // older Android versions covers the whole app though, so then it can't be told: asking again
      // would bring it back every time it's cancelled.
      this.promptDue = true;
    }
  }

  private lock(): void {
    if (this._enabled()) {
      this._locked.set(true);
      this.promptDue = true;
    }
  }

  private async promptIfDue(): Promise<void> {
    if (this.promptDue && this.active) {
      await this.unlock();
    }
  }

  /**
   * Biometrics only, as long as they work. If they can't be used (locked out after too many
   * attempts, removed from the device, Face ID not allowed for the app), the device's PIN or
   * passcode is asked for instead, so the user isn't shut out of the app for good.
   */
  private async authenticateToUnlock(): Promise<BiometricsResult> {
    const { available, deviceIsSecure } = await this.biometrics.status();
    if (available) {
      const result = await this.prompt(false);
      return result === 'lockout' && !this.promptDue ? this.prompt(true) : result;
    }
    // Without a PIN or passcode there is nothing left to ask for (removing it required entering it).
    return deviceIsSecure ? this.prompt(true) : 'ok';
  }

  private async prompt(allowDeviceCredential: boolean): Promise<BiometricsResult> {
    this.askingDeviceCredential = allowDeviceCredential;
    // The translations may still be loading when the app starts.
    await firstValueFrom(this.transloco.load(this.transloco.getActiveLang())).catch(() => undefined);
    return this.biometrics.authenticate({
      title: this.transloco.translate('LOCK.TITLE'),
      reason: this.transloco.translate('LOCK.REASON'),
      cancel: this.transloco.translate('SETTINGS.CANCEL'),
      allowDeviceCredential,
    });
  }
}
