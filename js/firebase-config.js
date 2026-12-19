// Import the functions you need from the SDKs you need
import { initializeApp } from "https://www.gstatic.com/firebasejs/9.23.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/9.23.0/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js";

// Your web app's Firebase configuration (Auth + Firestore only;
// media lives in Cloudflare R2, Firebase Storage is not used)
const firebaseConfig = {
    apiKey: "AIzaSyCdSDG9oWNl02PqBt3t0fNtIwceNHyuFmU",
    // Same-domain auth handler (proxied by vercel.json /__/auth/*) so
    // redirect sign-in survives Chrome third-party storage partitioning.
    authDomain: window.location.hostname.endsWith('.vercel.app')
      ? window.location.hostname
      : "eventsnap-fefcc.firebaseapp.com",
    projectId: "eventsnap-fefcc",
    messagingSenderId: "382256300419",
    appId: "1:382256300419:web:104428bae4a45fab3ab6b6"
};


// Initialize Firebase
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

export { auth, db };
