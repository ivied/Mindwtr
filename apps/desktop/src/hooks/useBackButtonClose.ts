import { useEffect, useRef } from 'react';

// The phone's Back button should close the open sheet or drawer, not leave the app.
// The app has no history-based routing, so one "guard" history entry is kept in front
// while anything is open; leaving it (Back) closes the topmost overlay.

type CloseHandler = () => void;

const GUARD_KEY = 'mindwtrOverlayGuard';
const openOverlays: { close: CloseHandler }[] = [];
let guardPushed = false;
let listening = false;

const isGuardCurrent = (): boolean => {
    const state = window.history.state as Record<string, unknown> | null;
    return Boolean(state && state[GUARD_KEY]);
};

const ensureGuard = () => {
    guardPushed = true;
    if (isGuardCurrent()) return;
    const state = (window.history.state as Record<string, unknown> | null) ?? {};
    window.history.pushState({ ...state, [GUARD_KEY]: true }, '');
};

const handlePopState = () => {
    // Arrived on the guard by going forward: nothing was dismissed.
    if (isGuardCurrent()) return;
    const hadGuard = guardPushed;
    guardPushed = false;
    const top = openOverlays[openOverlays.length - 1];
    if (top) {
        // Re-arm first: the overlay may refuse to close (unsaved changes) or sit above another one.
        ensureGuard();
        top.close();
        return;
    }
    // The overlay was already closed from the UI and only its guard was left behind:
    // this Back press was meant for the page before it.
    if (hadGuard) window.history.back();
};

/** While `active`, the browser/phone Back button calls `onClose` instead of navigating away. */
export function useBackButtonClose(active: boolean, onClose: CloseHandler): void {
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    useEffect(() => {
        if (!active || typeof window === 'undefined') return;
        const entry = { close: () => onCloseRef.current() };
        openOverlays.push(entry);
        if (!listening) {
            window.addEventListener('popstate', handlePopState);
            listening = true;
        }
        ensureGuard();
        return () => {
            const index = openOverlays.indexOf(entry);
            if (index >= 0) openOverlays.splice(index, 1);
        };
    }, [active]);
}
