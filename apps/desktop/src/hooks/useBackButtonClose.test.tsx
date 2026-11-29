import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

import { useBackButtonClose } from './useBackButtonClose';

const pressBack = async () => {
    await act(async () => {
        const popped = new Promise<void>((resolve) => {
            window.addEventListener('popstate', () => resolve(), { once: true });
        });
        window.history.back();
        await popped;
    });
};

describe('useBackButtonClose', () => {
    afterEach(() => {
        cleanup();
    });

    it('closes the open overlay on Back instead of leaving the page', async () => {
        const onClose = vi.fn();
        const lengthBefore = window.history.length;
        const { rerender } = renderHook(({ active }) => useBackButtonClose(active, onClose), {
            initialProps: { active: false },
        });
        expect(window.history.length).toBe(lengthBefore);

        rerender({ active: true });
        expect(window.history.length).toBe(lengthBefore + 1);

        await pressBack();
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('does not stack history entries when overlays are reopened', () => {
        const onClose = vi.fn();
        const { rerender } = renderHook(({ active }) => useBackButtonClose(active, onClose), {
            initialProps: { active: true },
        });
        const lengthWithGuard = window.history.length;

        rerender({ active: false });
        rerender({ active: true });
        rerender({ active: false });
        rerender({ active: true });

        expect(window.history.length).toBe(lengthWithGuard);
        expect(onClose).not.toHaveBeenCalled();
    });
});
