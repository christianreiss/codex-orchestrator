/** Notifications for this browser (docs/chat.md, "Notifications"). Permission is asked for on a click only. */
import { chatApi } from "../api/chat.ts";

const FLAG = "iris.chat.notify";

export const pushSupported = () => typeof navigator !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
/** An iPhone or iPad gives notifications only to a page on the home screen. */
export function needsHomeScreen(): boolean {
  if (typeof navigator === "undefined") return false;
  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return apple && !(navigator as Navigator & { standalone?: boolean }).standalone && !matchMedia("(display-mode: standalone)").matches;
}
/** Whether this browser was signed up: the page then lets go of the live answer while nobody looks. */
export function pushOn(): boolean {
  try { return pushSupported() && Notification.permission === "granted" && localStorage.getItem(FLAG) === "1"; } catch { return false; }
}
const remember = (on: boolean) => { try { if (on) localStorage.setItem(FLAG, "1"); else localStorage.removeItem(FLAG); } catch { /* asked again next visit */ } };

const registration = () => navigator.serviceWorker.getRegistration("/admin/chat");

export async function currentlyOn(): Promise<boolean> {
  if (!pushSupported() || Notification.permission !== "granted") return false;
  const on = !!(await (await registration())?.pushManager.getSubscription());
  remember(on);
  return on;
}

const bytes = (key: string) => Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function turnPushOn(): Promise<void> {
  // First, while the click still counts.
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Permission was not given.");
  const worker = await navigator.serviceWorker.register("/admin/chat-sw.js", { scope: "/admin/chat" });
  if (!worker.active) await new Promise<void>((resolve, reject) => {
    const coming = worker.installing ?? worker.waiting;
    if (!coming) return resolve();
    const timer = setTimeout(() => reject(new Error("The browser did not start the notification service.")), 10_000);
    coming.addEventListener("statechange", () => { if (coming.state === "activated") { clearTimeout(timer); resolve(); } });
  });
  const { key } = await chatApi.push();
  const subscription = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) });
  try { await chatApi.subscribePush(subscription.toJSON()); }
  catch (cause) { await subscription.unsubscribe(); throw cause; }
  remember(true);
}

/**
 * On an explicit sign-out: this browser stops getting this person's notifications. Each half is tried on its own,
 * and neither a failure nor a server that does not answer keeps anybody signed in.
 */
export async function forgetPush(waitMs = 3000): Promise<void> {
  const forget = async () => {
    if (!pushSupported()) return;
    const subscription = await (await registration())?.pushManager.getSubscription();
    if (subscription) await Promise.allSettled([chatApi.unsubscribePush(subscription.endpoint), subscription.unsubscribe()]);
    remember(false);
  };
  await Promise.race([forget().catch(() => {}), new Promise((resolve) => setTimeout(resolve, waitMs))]);
}

export async function turnPushOff(): Promise<void> {
  const subscription = await (await registration())?.pushManager.getSubscription();
  if (subscription) {
    await chatApi.unsubscribePush(subscription.endpoint);
    await subscription.unsubscribe();
  }
  remember(false);
}
