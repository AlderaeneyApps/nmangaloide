import { InjectionToken } from '@angular/core';
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { BiometricAuth, BiometryErrorType, type BiometryError } from '@aparajita/capacitor-biometric-auth';

export interface BiometricsStatus {
  /** Face or fingerprint recognition can be used now: it's enrolled, allowed and not locked out. */
  available: boolean;
  /** The device has a PIN, pattern, password or passcode. */
  deviceIsSecure: boolean;
}

/**
 * How a prompt ended. `cancelled`: the user closed it. `lockout`: too many failed attempts, so
 * biometrics are off until the device's PIN or passcode is entered. `failed`: anything else.
 */
export type BiometricsResult = 'ok' | 'cancelled' | 'lockout' | 'failed';

export interface BiometricsPromptOptions {
  title: string;
  reason: string;
  cancel: string;
  /** Accept the device's PIN, pattern or passcode too. */
  allowDeviceCredential: boolean;
}

/** The system's face / fingerprint prompt. Only used on Android and iOS. */
export interface Biometrics {
  readonly supported: boolean;
  status(): Promise<BiometricsStatus>;
  /** Shows the prompt. Never rejects. */
  authenticate(options: BiometricsPromptOptions): Promise<BiometricsResult>;
}

export const BIOMETRICS = new InjectionToken<Biometrics>('BIOMETRICS', {
  providedIn: 'root',
  factory: () => ({
    supported: Capacitor.isNativePlatform(),
    status: async () => {
      const { isAvailable, deviceIsSecure } = await BiometricAuth.checkBiometry();
      return { available: isAvailable, deviceIsSecure };
    },
    authenticate: async ({ title, reason, cancel, allowDeviceCredential }) => {
      try {
        await BiometricAuth.authenticate({
          androidTitle: title,
          reason,
          cancelTitle: cancel,
          allowDeviceCredential,
          // No "Enter password" button on iOS: without device credentials it would only close the prompt.
          iosFallbackTitle: allowDeviceCredential ? undefined : '',
          // Unlock as soon as the face is recognised, without another tap.
          androidConfirmationRequired: false,
        });
        return 'ok';
      } catch (error) {
        return resultOf(error);
      }
    },
  }),
});

function resultOf(error: unknown): BiometricsResult {
  switch ((error as Partial<BiometryError> | null)?.code) {
    case BiometryErrorType.userCancel:
      return 'cancelled';
    case BiometryErrorType.biometryLockout:
      return 'lockout';
    default:
      return 'failed';
  }
}

/**
 * - `left`: the app isn't in front any more: the app switcher or something else of the system's is
 *   over it (the biometric prompt too), or it's on its way to the background.
 * - `background`: it isn't visible at all.
 * - `returned`: it's in front again.
 */
export type AppPresence = 'left' | 'background' | 'returned';

export interface AppPresenceEvents {
  listen(listener: (presence: AppPresence) => void): void;
  /** Whether the app is in front now. */
  isActive(): Promise<boolean>;
}

export const APP_PRESENCE = new InjectionToken<AppPresenceEvents>('APP_PRESENCE', {
  providedIn: 'root',
  factory: () => {
    // The App plugin's events don't mean the same on both platforms:
    //                        iOS                  Android
    // appStateChange false   willResignActive     onStop
    // pause                  didEnterBackground   onPause
    const isIos = Capacitor.getPlatform() === 'ios';
    return {
      listen: (listener) => {
        void App.addListener('appStateChange', ({ isActive }) =>
          listener(isActive ? 'returned' : isIos ? 'left' : 'background'),
        );
        void App.addListener('pause', () => listener(isIos ? 'background' : 'left'));
      },
      isActive: async () => (await App.getState()).isActive,
    };
  },
});
