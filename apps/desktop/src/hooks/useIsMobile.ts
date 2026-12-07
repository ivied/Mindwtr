import { useSyncExternalStore } from 'react';

// Matches Tailwind's `max-md:` variant, so layout classes and behaviour switch together.
export const MOBILE_MEDIA_QUERY = '(max-width: 767px)';

const getMediaQueryList = (): MediaQueryList | null => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
    return window.matchMedia(MOBILE_MEDIA_QUERY);
};

const subscribe = (onChange: () => void) => {
    const mediaQuery = getMediaQueryList();
    if (!mediaQuery) return () => { };
    mediaQuery.addEventListener('change', onChange);
    return () => mediaQuery.removeEventListener('change', onChange);
};

const getSnapshot = () => getMediaQueryList()?.matches ?? false;

/** True on phone-width viewports: the sidebar becomes a drawer and a task opens as a full-screen sheet. */
export function useIsMobile(): boolean {
    return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
