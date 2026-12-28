// Notifications of Iris Chat, and nothing else: no cache and no fetch handler. A push carries the title of a
// conversation and what happened in it, never text of an answer (docs/chat.md, "Notifications").
self.addEventListener("push", (event) => {
  let notice = {};
  try { notice = event.data.json(); } catch { /* shown without words rather than not at all */ }
  event.waitUntil(self.registration.showNotification(String(notice.title || "Iris Chat"), {
    body: String(notice.body || ""),
    icon: "/admin/chat-icon-192.png",
    tag: String(notice.conversation_id || "iris-chat"),
    data: { conversation: String(notice.conversation_id || "") },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const id = event.notification.data?.conversation ?? "";
  // Only an id becomes part of the address.
  const url = new URL(/^[0-9a-f-]{36}$/i.test(id) ? `/admin/chat/${id}` : "/admin/chat", self.location.origin).href;
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = pages.find((page) => page.url === url) ?? pages.find((page) => new URL(page.url).pathname.startsWith("/admin/chat"));
    if (!open) return self.clients.openWindow(url);
    await open.focus();
    // A page this worker does not control cannot be sent elsewhere; it gets a window of its own then.
    if (open.url !== url) await open.navigate(url).catch(() => self.clients.openWindow(url));
  })());
});
