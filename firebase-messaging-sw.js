
importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js");

firebase.initializeApp({
  apiKey: "AIzaSyBV38ToxpkslzSfO37KvK4RDCFmZDI8WVo",
  authDomain: "shuraksha-life.firebaseapp.com",
  projectId: "shuraksha-life",
  storageBucket: "shuraksha-life.firebasestorage.app",
  messagingSenderId: "162801541016",
  appId: "1:162801541016:web:d0f632dd87fca85ec795ed",
  measurementId: "G-WH5K4XLEKN"
});

const messaging = firebase.messaging();

// FCM automatically displays background notification payloads.
// Do not add another showNotification handler,
// otherwise duplicate notifications may appear.

self.addEventListener("notificationclick", function(event) {
  event.notification.close();

  const targetUrl = "https://shurakshalife.in/admin.html";

  event.waitUntil(
    clients.matchAll({
      type: "window",
      includeUncontrolled: true
    }).then(function(windowClients) {
      for (const client of windowClients) {
        if (client.url.startsWith("https://shurakshalife.in/")) {
          return client.focus();
        }
      }

      return clients.openWindow(targetUrl);
    })
  );
});
