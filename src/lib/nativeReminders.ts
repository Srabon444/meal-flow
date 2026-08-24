import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
  createChannel,
  Importance
} from '@tauri-apps/plugin-notification';
import { supabase } from './supabase';
import { localToday } from './meals';

export const ORDER_BROADCAST_CHANNEL_ID = 'order-broadcast';
let orderChannelReady = false;

// Sound resource is bundled from static/sounds/order-notification.wav into
// gen/android/app/src/main/res/raw/order_notify.wav at build time - see
// .github/scripts/patch-android-sound.mjs. Android resource names must be
// lowercase with no extension when referenced from code.
export async function ensureOrderBroadcastChannel(): Promise<void> {
  if (orderChannelReady) return;
  await createChannel({
    id: ORDER_BROADCAST_CHANNEL_ID,
    name: 'Order reminders',
    importance: Importance.High,
    sound: 'order_notify'
  });
  orderChannelReady = true;
}

function isTauriAndroid(): boolean {
  return '__TAURI_INTERNALS__' in window && /Android/i.test(navigator.userAgent);
}

function isTauriNative(): boolean {
  return '__TAURI_INTERNALS__' in window;
}

function alreadyNotifiedToday(key: string): boolean {
  return localStorage.getItem(key) === localToday();
}

function markNotifiedToday(key: string): void {
  localStorage.setItem(key, localToday());
}

async function notifyOnce(key: string, title: string, body: string): Promise<void> {
  if (alreadyNotifiedToday(key)) return;
  let granted = await isPermissionGranted();
  if (!granted) {
    granted = (await requestPermission()) === 'granted';
  }
  if (!granted) return;
  sendNotification({ title, body });
  markNotifiedToday(key);
}

// Device-local clock, same philosophy as localToday() elsewhere in this app —
// the office runs in one timezone and every existing "today" check is already
// client-local, not server-side Asia/Dhaka.
async function checkEmployeeReminder(userId: string): Promise<void> {
  const now = new Date();
  if (now.getHours() < 9) return;
  const today = localToday();
  const { data } = await supabase
    .from('meal_entries')
    .select('id')
    .eq('user_id', userId)
    .eq('entry_date', today)
    .eq('status', 'CONFIRMED')
    .maybeSingle();
  if (!data) {
    await notifyOnce(
      `mealflow-employee-reminder-${userId}`,
      'MealFlow',
      "You haven't ordered today yet."
    );
  }
}

async function checkAdminReminder(userId: string): Promise<void> {
  const now = new Date();
  if (now.getHours() < 10 || (now.getHours() === 10 && now.getMinutes() < 30)) return;
  const today = localToday();
  const { data } = await supabase
    .from('ordering_pause')
    .select('paused_date')
    .eq('paused_date', today)
    .maybeSingle();
  if (!data) {
    await notifyOnce(
      `mealflow-admin-reminder-${userId}`,
      'MealFlow',
      'Ordering is still open — close it if needed.'
    );
  }
}

// Android and Desktop: the admin's on-demand "notify to order" broadcast
// (see notify-order edge function) reaches any open Tauri app — Android or
// desktop — via this Realtime subscription on the row it inserts.
// Web gets a real push via the service worker instead (push.ts).
function initOrderBroadcastListener(): () => void {
  // Only Android needs the channel setup (sound/importance grouping).
  if (isTauriAndroid()) void ensureOrderBroadcastChannel();
  const channel = supabase
    .channel('order-broadcast-listener')
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'order_broadcasts' },
      () => {
        void (async () => {
          let granted = await isPermissionGranted();
          if (!granted) granted = (await requestPermission()) === 'granted';
          if (!granted) return;
          // channelId is Android-only — desktop notification plugin
          // doesn't support channels and will error if one is passed.
          sendNotification({
            ...(isTauriAndroid() ? { channelId: ORDER_BROADCAST_CHANNEL_ID } : {}),
            title: 'MealFlow',
            body: 'Time to order your meal!'
          });
        })();
      }
    )
    .subscribe();
  return () => void supabase.removeChannel(channel);
}

/** Starts the foreground reminder loop: everyone gets the 9am "haven't ordered"
 *  check, admins additionally get the 10:30am "ordering still open" check. Runs on
 *  any Tauri build (desktop or Android) — web already gets real push instead (see
 *  push.ts). Employees (Android + desktop) also get the on-demand order-broadcast
 *  listener; FCM token registration stays Android-only. Returns a cleanup function
 *  for onDestroy. */
export function initNativeReminders(userId: string, role: 'employee' | 'admin'): () => void {
  if (!isTauriNative()) return () => {};
  const check = () => {
    void checkEmployeeReminder(userId);
    if (role === 'admin') void checkAdminReminder(userId);
  };
  check();
  const interval = setInterval(check, 15 * 60 * 1000);
  // Both Android and Desktop get the order broadcast listener — web gets a
  // real push via the service worker (push.ts) so doesn't need this.
  const stopBroadcastListener =
    role === 'employee' && isTauriNative() ? initOrderBroadcastListener() : () => {};
  return () => {
    clearInterval(interval);
    stopBroadcastListener();
  };
}
