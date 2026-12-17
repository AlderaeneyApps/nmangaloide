// Polyfills for running unit tests under jsdom (the default Vitest environment).
// Ionic components such as ion-menu and ion-split-pane query `window.matchMedia`,
// which jsdom does not implement.
if (!window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

// jsdom doesn't implement element scrolling, which scrollable ion-segment uses.
if (!Element.prototype.scrollTo) {
  Element.prototype.scrollTo = () => undefined;
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => undefined;
}

// jsdom lacks object URLs. Keep their lifetime observable in the CBZ tests.
{
  let nextUrl = 0;
  URL.createObjectURL = () => `blob:test-${++nextUrl}`;
  URL.revokeObjectURL = () => undefined;
}
