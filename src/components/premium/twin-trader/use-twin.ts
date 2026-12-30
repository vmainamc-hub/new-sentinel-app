import { useEffect, useSyncExternalStore } from 'react';
import { twinRunner } from './runner-instance';

export function useTwin(scan = true) {
    useEffect(() => (scan ? twinRunner.retainScan() : undefined), [scan]);
    return useSyncExternalStore(twinRunner.subscribe, twinRunner.getSnapshot, twinRunner.getSnapshot);
}
