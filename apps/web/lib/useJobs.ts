'use client';
import { useEffect, useRef } from 'react';
import type { JobEvent } from '@toonforge/shared';
import { API_URL } from './api';

/** Subscribes to the workspace's job event stream for the life of the component. */
export function useJobEvents(onEvent: (e: JobEvent) => void) {
  const handler = useRef(onEvent);
  handler.current = onEvent;
  useEffect(() => {
    const source = new EventSource(`${API_URL}/v1/events`, { withCredentials: true });
    const listen = (ev: MessageEvent<string>) => handler.current(JSON.parse(ev.data) as JobEvent);
    for (const name of ['job.progress', 'job.succeeded', 'job.failed']) source.addEventListener(name, listen as EventListener);
    return () => source.close();
  }, []);
}
