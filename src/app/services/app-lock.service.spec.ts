import { TestBed } from '@angular/core/testing';

import { APP_PRESENCE, AppPresence, BIOMETRICS, BiometricsPromptOptions, BiometricsResult } from '../native/biometrics';
import { DEVICE_PREFERENCES } from '../native/download-folder';
import { getTranslocoTestingModule } from '../testing/transloco-testing';
import { AppLockService } from './app-lock.service';

import { describe, beforeEach, afterEach, it, expect, vi } from 'vitest';

describe('AppLockService', () => {
  let saved: Map<string, string>;
  let status: { available: boolean; deviceIsSecure: boolean };
  let emit: (presence: AppPresence) => void;
  /** Ends the open prompt. */
  let finish: (result: BiometricsResult) => void;
  let authenticate: ReturnType<typeof vi.fn<(options: BiometricsPromptOptions) => Promise<BiometricsResult>>>;
  let isActive: boolean;

  function create(supported = true): AppLockService {
    TestBed.configureTestingModule({
      imports: [getTranslocoTestingModule()],
      providers: [
        { provide: BIOMETRICS, useValue: { supported, status: async () => status, authenticate } },
        { provide: APP_PRESENCE, useValue: { listen: (l: typeof emit) => (emit = l), isActive: async () => isActive } },
        {
          provide: DEVICE_PREFERENCES,
          useValue: {
            get: async (key: string) => saved.get(key) ?? null,
            set: async (key: string, value: string) => void saved.set(key, value),
            remove: async (key: string) => void saved.delete(key),
          },
        },
      ],
    });
    return TestBed.inject(AppLockService);
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve));
  const end = async (result: BiometricsResult) => {
    finish(result);
    await settle();
  };
  const send = async (...events: AppPresence[]) => {
    events.forEach((event) => emit(event));
    await settle();
  };
  /** The app with the lock on, its first prompt open. */
  const open = async () => {
    const lock = create();
    await lock.load();
    void lock.start();
    await settle();
    return lock;
  };

  beforeEach(() => {
    saved = new Map([['biometric_lock', '1']]);
    status = { available: true, deviceIsSecure: true };
    isActive = true;
    authenticate = vi.fn((_options: BiometricsPromptOptions) => new Promise<BiometricsResult>((resolve) => (finish = resolve)));
  });

  afterEach(() => vi.restoreAllMocks());

  it('does not lock the app unless it was turned on', async () => {
    saved.clear();
    const lock = await open();
    await send('left', 'background', 'returned');
    expect(lock.locked()).toBe(false);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('does nothing in the browser', async () => {
    const lock = create(false);
    await lock.load();
    expect(lock.locked()).toBe(false);
  });

  it('is locked as soon as the setting is read, until the biometrics are recognised', async () => {
    const lock = create();
    await lock.load();
    expect(lock.locked()).toBe(true);
    void lock.start();
    await settle();
    expect(authenticate).toHaveBeenCalledExactlyOnceWith({
      title: 'nMangaloide is locked',
      reason: 'Verify your identity to use the app.',
      cancel: 'Cancel',
      allowDeviceCredential: false,
    });
    expect(lock.locked()).toBe(true);
    await end('ok');
    expect(lock.locked()).toBe(false);
  });

  it('waits until the app is in front to show the first prompt', async () => {
    isActive = false;
    await open();
    expect(authenticate).not.toHaveBeenCalled();
    await send('returned');
    expect(authenticate).toHaveBeenCalledOnce();
  });

  it('locks in the app switcher, even without reaching the background, and asks again on return', async () => {
    const lock = await open();
    await end('ok');
    await send('left');
    expect(lock.locked()).toBe(true);
    expect(authenticate).toHaveBeenCalledTimes(1);
    await send('returned');
    expect(authenticate).toHaveBeenCalledTimes(2);
    await end('ok');
    expect(lock.locked()).toBe(false);
  });

  it('is not locked again by the prompt itself taking the focus', async () => {
    const lock = await open();
    await send('left');
    await end('ok');
    await send('returned');
    expect(lock.locked()).toBe(false);
    expect(authenticate).toHaveBeenCalledOnce();
  });

  it('ignores a successful prompt from before the app went into the background', async () => {
    const lock = await open();
    await send('left', 'background');
    await end('ok');
    expect(lock.locked()).toBe(true);
    await send('returned');
    expect(authenticate).toHaveBeenCalledTimes(2);
    await end('ok');
    expect(lock.locked()).toBe(false);
  });

  it('stays locked after cancelling, without asking again until the button is tapped', async () => {
    const lock = await open();
    await send('left');
    await end('cancelled');
    await send('returned');
    expect(lock.locked()).toBe(true);
    expect(authenticate).toHaveBeenCalledOnce();
    void lock.unlock();
    await settle();
    await end('ok');
    expect(lock.locked()).toBe(false);
  });

  // Android reports leaving the app as a prompt cancelled by the user.
  for (const [order, result] of [['before', 'failed'], ['before', 'cancelled'], ['after', 'failed'], ['after', 'cancelled']] as const) {
    it(`asks again when the app was left during the prompt, which ends (${result}) ${order} coming back`, async () => {
      const lock = await open();
      await send('left', 'background');
      if (order === 'before') {
        await end(result);
        await send('returned');
      } else {
        await send('returned');
        await end(result);
      }
      expect(lock.locked()).toBe(true);
      expect(authenticate).toHaveBeenCalledTimes(2);
    });
  }

  it('asks for the PIN or passcode only when the biometrics are locked out', async () => {
    const lock = await open();
    await end('lockout');
    expect(authenticate).toHaveBeenCalledTimes(2);
    expect(authenticate.mock.lastCall?.[0].allowDeviceCredential).toBe(true);
    expect(lock.locked()).toBe(true);
    await end('ok');
    expect(lock.locked()).toBe(false);
  });

  it('asks for the PIN or passcode when the biometrics were removed from the device', async () => {
    status = { available: false, deviceIsSecure: true };
    await open();
    expect(authenticate.mock.lastCall?.[0].allowDeviceCredential).toBe(true);
  });

  it('does not bring a cancelled PIN screen back, though it covers the app on older Android versions', async () => {
    status = { available: false, deviceIsSecure: true };
    const lock = await open();
    await send('left', 'background');
    await end('cancelled');
    await send('returned');
    expect(lock.locked()).toBe(true);
    expect(authenticate).toHaveBeenCalledOnce();
  });

  it('opens when the device has neither biometrics nor a PIN any more', async () => {
    status = { available: false, deviceIsSecure: false };
    const lock = await open();
    expect(lock.locked()).toBe(false);
  });

  it('is only turned on once the biometrics are recognised', async () => {
    saved.clear();
    const lock = await open();
    const cancelled = lock.enable();
    await settle();
    await end('cancelled');
    expect(await cancelled).toBe('cancelled');
    expect(lock.enabled()).toBe(false);
    expect(saved.size).toBe(0);

    const enabled = lock.enable();
    await settle();
    await end('ok');
    expect(await enabled).toBe('ok');
    expect(lock.enabled()).toBe(true);
    expect(lock.locked()).toBe(false);
    expect(saved.get('biometric_lock')).toBe('1');

    await lock.disable();
    expect(saved.size).toBe(0);
    await send('left');
    expect(lock.locked()).toBe(false);
  });

  it('cannot be turned on without biometrics', async () => {
    saved.clear();
    status = { available: false, deviceIsSecure: true };
    const lock = await open();
    expect(await lock.enable()).toBe('unavailable');
    expect(authenticate).not.toHaveBeenCalled();
  });
});
