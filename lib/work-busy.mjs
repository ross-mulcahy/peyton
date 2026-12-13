import { fail } from './store.mjs';

// Scheduling contention is a wait, not a failed ticket or permission request.
export const workBusy = () =>
  Object.assign(fail('Work is already active. Wait for the current operation to finish.', 409), {
    code: 'PEYTON_WORK_BUSY'
  });
export const isWorkBusy = error => error?.code === 'PEYTON_WORK_BUSY';
