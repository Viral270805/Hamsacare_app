import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { initializeApp } from 'firebase/app';
import { 
    getAuth, 
    signInWithCustomToken, 
    onAuthStateChanged,
    createUserWithEmailAndPassword,
    signInWithEmailAndPassword,
    signOut
} from 'firebase/auth';
import { 
    getFirestore, 
    collection, 
    query, 
    onSnapshot, 
    addDoc, 
    serverTimestamp, 
    doc,
    setDoc,
    updateDoc,
    where,
    getDocs,
    deleteDoc
} from 'firebase/firestore';

// --- Configuration & Global Variables ---

// !!! REQUIRED: INSERT YOUR FIREBASE CONFIG HERE !!!
// Replace this with your actual Firebase project configuration.
// If running locally, you must fill these out or the app will show a Configuration Error.
const FALLBACK_FIREBASE_CONFIG = {
    // IMPORTANT: REPLACE THESE WITH YOUR ACTUAL KEYS!
    apiKey: "",
  authDomain: "",
  projectId: "",
  storageBucket: "",
  messagingSenderId: "",
  appId: "",
  measurementId: ""
};

// Logic to determine config source (prefers environment config if available, otherwise uses fallback)
const isCanvasEnvironment = typeof __firebase_config !== 'undefined';
const firebaseConfig = isCanvasEnvironment 
    ? JSON.parse(__firebase_config) 
    : FALLBACK_FIREBASE_CONFIG;

const initialAuthToken = typeof __initial_auth_token !== 'undefined' ? __initial_auth_token : null;
const appId = typeof __app_id !== 'undefined' ? __app_id : 'hamsa-care-local-app'; // Default ID for local testing

const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-05-20:generateContent?key=`;
const GEMINI_API_KEY = ""; // Placeholder for Gemini API Key

// --- Mock Data ---

const MOTIVATIONAL_QUOTES = [
    "“Healing takes courage, and we all have courage, even if we have to dig a little to find it.” — Tori Amos",
    "“Your present circumstances don't determine where you can go; they merely determine where you start.” — Nido Qubein",
    "“The strongest people are those who win battles we know nothing about.” — Jonathan Harnisch"
];

const resourceData = [
    { id: 1, title: "5-Min Stress Reduction", type: "Audio", description: "Quick breathing exercise for instant calm." },
    { id: 2, title: "Understanding Burnout", type: "Video", description: "Guide on managing academic stress." },
    { id: 3, title: "Sleep Hygiene Guide", type: "Guide", description: "Tips for better sleep patterns." },
];

const memePlaceholders = [
    "https://placehold.co/400x300/e0f7fa/00bcd4?text=Study+Stress",
    "https://placehold.co/400x450/fff8e1/ff9800?text=Exam+Overload",
    "https://placehold.co/400x350/ffebee/e91e63?text=Social+Battery+Low",
    "https://placehold.co/400x500/e8eaf6/3f51b5?text=Weekend+Mood",
];

// --- Utility Functions ---

/**
 * Custom fetch function with exponential backoff for API calls.
 */
const fetchWithBackoff = async (url, options, retries = 3) => {
    for (let i = 0; i < retries; i++) {
        try {
            const response = await fetch(url, options);
            if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
            return response.json();
        } catch (error) {
            if (i === retries - 1) throw error;
            const delay = Math.pow(2, i) * 1000;
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
};

/**
 * Calls Gemini for empathetic chat response.
 */
const callGeminiChat = async (userQuery) => {
    const systemPrompt = "You are Hamsa, an AI-guided first-aid support agent for college students. Your goal is to be empathetic, acknowledge their feelings, provide a brief coping tip (like deep breathing or a 1-minute stretch), and strongly recommend booking a professional if they express severe distress (e.g., words like 'crisis', 'hopeless', or 'self-harm'). Keep your response brief, positive, and under 50 words.";

    const payload = {
        contents: [{ parts: [{ text: userQuery }] }],
        systemInstruction: { parts: [{ text: systemPrompt }] },
    };

    try {
        const response = await fetchWithBackoff(`${GEMINI_API_URL}${GEMINI_API_KEY}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        return response.candidates?.[0]?.content?.parts?.[0]?.text || "I'm currently unable to respond, but please consider booking an appointment.";
    } catch (e) {
        console.error("Gemini Chatbot API Error:", e);
        return "I'm here to listen. If you feel overwhelmed, remember to breathe deeply or reach out to a professional counselor immediately.";
    }
};

/**
 * Calls Gemini to draft a structured diagnosis summary.
 */
const callGeminiDiagnosis = async (sessionNotes) => {
    const systemPrompt = "You are a professional assistant for a college counselor. Based on the session notes provided, draft a concise 'Diagnosis Summary' (1-2 sentences) and list 3-4 specific 'Recommendations' suitable for a student's follow-up plan. Format the output strictly in a single JSON object.";
    
    const userQuery = `Session Notes: "${sessionNotes}"`;

    const payload = {
        contents: [{ parts: [{ text: userQuery }] }],
        systemInstruction: { parts: [{ text: systemPrompt }] },
        generationConfig: {
            responseMimeType: "application/json",
            responseSchema: {
                type: "OBJECT",
                properties: {
                    summary: { type: "STRING", description: "Concise diagnosis summary." },
                    recommendations: { type: "ARRAY", items: { type: "STRING" } }
                }
            }
        }
    };

    try {
        const response = await fetchWithBackoff(`${GEMINI_API_URL}${GEMINI_API_KEY}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        
        const jsonText = response.candidates?.[0]?.content?.parts?.[0]?.text;
            // The JSON object may be wrapped in triple backticks by the model, so we clean it up
            const cleanedJsonText = jsonText.replace(/```json\n|```/g, '').trim();
            return JSON.parse(cleanedJsonText);

    } catch (e) {
        console.error("Gemini Diagnosis API Error:", e);
        return { 
            summary: "Draft failed due to API error. Please enter manually.", 
            recommendations: ["Ensure manual entry is completed."] 
        };
    }
};

// --- Main Application Component ---

function App() {
    const [db, setDb] = useState(null);
    const [auth, setAuth] = useState(null);
    const [userId, setUserId] = useState(null);
    const [userEmail, setUserEmail] = useState(null);
    const [role, setRole] = useState(null); // 'Student', 'Counselor', or null
    const [authMode, setAuthMode] = useState('loading'); // 'loading', 'signup', 'login', 'loading_motivational', 'main', 'error'
    const [isAuthChecked, setIsAuthChecked] = useState(false); // New flag to control initial sign-in

    // Real-time Firestore Data States
    const [peerPosts, setPeerPosts] = useState([]);
    const [bookings, setBookings] = useState([]);
    const [feedback, setFeedback] = useState([]);
    const [diagnosis, setDiagnosis] = useState([]);

    // 1. Firebase Initialization and Authentication
    useEffect(() => {
        try {
            // Check for configuration validity before initialization
            if (!firebaseConfig.projectId || firebaseConfig.projectId === "your-project-id") {
                throw new Error("Missing or placeholder Firebase Project ID.");
            }

            const app = initializeApp(firebaseConfig);
            const firestore = getFirestore(app);
            const authInstance = getAuth(app);
            setDb(firestore);
            setAuth(authInstance);

            const unsubscribeAuth = onAuthStateChanged(authInstance, async (user) => {
                if (user) {
                    setUserId(user.uid);
                    setUserEmail(user.email || 'Anonymous');
                    
                    // Fetch user role from Firestore (Crucial for persistent login)
                    const userProfileCollection = collection(firestore, `artifacts/${appId}/users/${user.uid}/profile`);
                    const q = query(userProfileCollection, where("id", "==", user.uid));
                    const userDocs = await getDocs(q);
                    
                    let userRole = 'Student'; // Default to Student if profile data is missing
                    if (!userDocs.empty) {
                        userRole = userDocs.docs[0].data().role;
                    }

                    setRole(userRole);
                    setAuthMode('main'); 
                } else {
                    // FIX: Only move to login if we know auth is fully checked and user is definitively null
                    if (isAuthChecked) {
                        setUserId(null);
                        setRole(null);
                        setAuthMode('login');
                    } else if (initialAuthToken) {
                         // Fallback logic for custom token environment setup
                    } else {
                         // Prevent infinite loop: Set flag and then move to login
                         setIsAuthChecked(true);
                         setAuthMode('login');
                    }
                }
                
                // Mark initial check complete after the first run
                if (!isAuthChecked) {
                    setIsAuthChecked(true);
                }
            });

            // Note: Since we are using explicit email/password auth, 
            // the signInWithCustomToken logic is largely redundant but kept for environment compatibility.
            
            return () => unsubscribeAuth();
        } catch (e) {
            console.error("Firebase initialization failed: ", e);
            if (e.message.includes("Missing or placeholder Firebase Project ID")) {
                setAuthMode('error');
            } else {
                 setAuthMode('login');
            }
        }
    }, [isAuthChecked]); 

    // 2. Real-time Data Listeners
    useEffect(() => {
        if (!db || !userId || authMode !== 'main') return;

        const getCollection = (name) => collection(db, `artifacts/${appId}/public/data/${name}`);

        // Listener 1: Peer Posts (Public)
        const unsubscribePosts = onSnapshot(query(getCollection('peer_posts')), (snapshot) => {
            const posts = snapshot.docs.map(doc => ({
                id: doc.id,
                ...doc.data(),
                timestamp: doc.data().timestamp?.toDate().toLocaleString() || 'just now'
            }));
            posts.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
            setPeerPosts(posts);
        }, (error) => console.error("Error listening to peer posts:", error));

        // Listener 2: Bookings (Shared)
        const unsubscribeBookings = onSnapshot(query(getCollection('bookings')), (snapshot) => {
            const bookingsData = snapshot.docs.map(doc => ({
                id: doc.id,
                ...doc.data(),
                timestamp: doc.data().timestamp?.toDate().toLocaleString() || 'just now'
            }));
            bookingsData.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
            setBookings(bookingsData);
        }, (error) => console.error("Error listening to bookings:", error));

        // Listener 3 & 4: Feedback/Diagnosis (Shared)
        const unsubscribeFeedback = onSnapshot(query(getCollection('feedback')), (snapshot) => {
            setFeedback(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })));
        }, (error) => console.error("Error listening to feedback:", error));
        
        const unsubscribeDiagnosis = onSnapshot(query(getCollection('diagnosis')), (snapshot) => {
            setDiagnosis(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })));
        }, (error) => console.error("Error listening to diagnosis:", error));


        return () => {
            unsubscribePosts();
            unsubscribeBookings();
            unsubscribeFeedback();
            unsubscribeDiagnosis();
        };

    }, [db, userId, authMode]);

    // --- Components ---

    const MotivationalLoadingScreen = ({ onFinish }) => {
        const [quote, setQuote] = useState(MOTIVATIONAL_QUOTES[0]);
        const [progress, setProgress] = useState(0);

        useEffect(() => {
            if (progress >= 100) {
                setTimeout(onFinish, 800);
                return;
            }
            
            const timer = setTimeout(() => {
                setQuote(MOTIVATIONAL_QUOTES[Math.floor(Math.random() * MOTIVATIONAL_QUOTES.length)]);
                setProgress(p => Math.min(100, p + 25));
            }, 700);

            return () => clearTimeout(timer);
        }, [progress, onFinish]);

        return (
            <div className="flex flex-col justify-center items-center h-screen bg-gradient-to-br from-indigo-50 via-purple-50 to-teal-50 p-6 text-center">
                <h1 className="text-4xl font-extrabold text-indigo-700 mb-6 animate-pulse">HamsaCare Loading...</h1>
                <div className="text-xl italic text-gray-700 max-w-lg mb-8 h-20 flex items-center justify-center transition-opacity duration-500">
                    {quote}
                </div>
                <div className="w-64 bg-gray-200 rounded-full h-3 shadow-inner">
                    <div 
                        className="bg-gradient-to-r from-teal-400 to-indigo-600 h-3 rounded-full transition-all duration-700 shadow-lg" 
                        style={{ width: `${progress}%` }}
                    ></div>
                </div>
            </div>
        );
    };

    const AuthScreen = ({ mode, setMode }) => {
        const [email, setEmail] = useState('');
        const [password, setPassword] = useState('');
        const [isCounselor, setIsCounselor] = useState(false); 
        const [error, setError] = useState('');
        
        const handleAuth = async () => {
            if (!email || !password) {
                setError('Please enter a valid email and password.');
                return;
            }
            setError('');

            try {
                let userCredential;
                if (mode === 'signup') {
                    userCredential = await createUserWithEmailAndPassword(auth, email, password);
                    
                    // Store user role in Firestore upon sign-up (using a consistent profile path)
                    const userProfileCollection = collection(db, `artifacts/${appId}/users/${userCredential.user.uid}/profile`);
                    await addDoc(userProfileCollection, {
                        id: userCredential.user.uid,
                        email: email,
                        role: isCounselor ? 'Counselor' : 'Student',
                        timestamp: serverTimestamp()
                    });
                } else { // mode === 'login'
                    userCredential = await signInWithEmailAndPassword(auth, email, password);
                }
                
                // onAuthStateChanged listener handles setting state and routing to 'main'
                
            } catch (e) {
                console.error("Authentication Error:", e);
                let message = "Authentication failed. ";
                if (e.code === 'auth/email-already-in-use') {
                    message = "Email is already in use. Try logging in.";
                } else if (e.code === 'auth/user-not-found' || e.code === 'auth/wrong-password') {
                    message = "Invalid email or password.";
                } else if (e.code === 'auth/weak-password') {
                     message = "Password should be at least 6 characters.";
                } else if (e.code === 'auth/network-request-failed') {
                    message = "Network error. Check your connection.";
                } else {
                    message += "Please check console for details.";
                }
                setError(message);
            }
        };

        const studentClass = !isCounselor 
            ? 'bg-gradient-to-r from-purple-600 to-indigo-600 text-white shadow-xl shadow-purple-500/50 border-2 border-indigo-400' 
            : 'bg-white text-gray-700 shadow-md hover:bg-indigo-50';
            
        const counselorClass = isCounselor 
            ? 'bg-gradient-to-r from-purple-600 to-indigo-600 text-white shadow-xl shadow-purple-500/50 border-2 border-indigo-400' 
            : 'bg-white text-gray-700 shadow-md hover:bg-indigo-50';

        return (
            <div className="flex justify-center items-center min-h-screen bg-gradient-to-br from-purple-50 to-teal-50 p-4">
                <div className="w-full max-w-md bg-white p-8 rounded-3xl shadow-2xl border border-indigo-100 transform transition duration-500 hover:scale-[1.01]">
                    <h2 className="text-3xl font-extrabold text-center text-indigo-700 mb-8">
                        {mode === 'login' ? 'Welcome Back!' : 'Join HamsaCare'}
                    </h2>
                    
                    {/* Role Toggles */}
                    <div className="flex mb-8 space-x-4">
                        <button
                            onClick={() => setIsCounselor(false)}
                            className={`flex-1 p-3 font-semibold rounded-2xl transition duration-300 ${studentClass}`}
                        >
                            <svg className="w-5 h-5 inline mr-2" fill="currentColor" viewBox="0 0 20 20"><path d="M10 9a3 3 0 100-6 3 3 0 000 6zm-7 9a7 7 0 1114 0H3z"/></svg>
                            Student/Patient
                        </button>
                        <button
                            onClick={() => setIsCounselor(true)}
                            className={`flex-1 p-3 font-semibold rounded-2xl transition duration-300 ${counselorClass}`}
                        >
                            <svg className="w-5 h-5 inline mr-2" fill="currentColor" viewBox="0 0 20 20"><path d="M13 6a3 3 0 11-6 0 3 3 0 016 0zm-7 6a6 6 0 006 6h1a6 6 0 00-6-6H6z"/></svg>
                            Counselor/Doctor
                        </button>
                    </div>

                    <div className="mb-6">
                        <label className="block text-gray-700 font-bold mb-2">Email</label>
                        <input
                            type="email"
                            placeholder="Enter your email"
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            className="w-full px-4 py-3 border border-gray-300 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition duration-150 shadow-inner"
                        />
                    </div>
                    
                    <div className="mb-8">
                        <label className="block text-gray-700 font-bold mb-2">Password</label>
                        <input
                            type="password"
                            placeholder="Enter your password"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            className="w-full px-4 py-3 border border-gray-300 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition duration-150 shadow-inner"
                        />
                    </div>

                    {error && <p className="text-sm text-rose-500 mb-4 font-medium">{error}</p>}
                    
                    <button
                        onClick={handleAuth}
                        className="w-full p-4 text-white font-extrabold text-lg rounded-2xl 
                                   bg-gradient-to-r from-purple-700 to-indigo-700 
                                   shadow-xl shadow-indigo-600/40 hover:from-purple-800 hover:to-indigo-800 transition duration-300 transform hover:scale-[1.02]"
                    >
                        {mode === 'login' ? 'Sign In' : 'Sign Up'}
                    </button>

                    <div className="text-center mt-6 text-gray-600">
                        {mode === 'login' ? "Don't have an account?" : "Already have an account?"}
                        <button
                            onClick={() => {
                                setError(''); // Clear error when switching mode
                                setMode(mode === 'login' ? 'signup' : 'login');
                            }}
                            className="ml-2 font-bold text-purple-700 hover:text-indigo-600 transition"
                        >
                            {mode === 'login' ? 'Sign up' : 'Sign in'}
                        </button>
                    </div>
                </div>
            </div>
        );
    };

    const ProfileDropdown = ({ userEmail, role, onLogout }) => {
        const [isOpen, setIsOpen] = useState(false);
        const [isModalOpen, setIsModalOpen] = useState(false);
        const roleText = role === 'Student' ? 'Student/Patient' : 'Counselor/Doctor';
        const roleColor = role === 'Student' ? 'text-teal-600 bg-teal-100' : 'text-purple-600 bg-purple-100';

        return (
            <div className="relative">
                {/* Profile Icon */}
                <button
                    onClick={() => setIsOpen(!isOpen)}
                    className="p-2 rounded-full bg-white text-indigo-600 hover:shadow-lg transition duration-200 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                    <svg className="w-6 h-6" fill="currentColor" viewBox="0 0 20 20"><path d="M10 9a3 3 0 100-6 3 3 0 000 6zm-7 9a7 7 0 1114 0H3z"/></svg>
                    
                </button>

                {/* Dropdown Menu */}
                {isOpen && (
                    <div className="absolute right-0 mt-3 w-64 bg-white rounded-xl shadow-2xl py-3 border border-gray-100 z-10 animate-fade-in-down">
                        <div className="px-4 py-2 border-b border-gray-100">
                            <p className="text-sm font-bold text-gray-800 truncate">{userEmail}</p>
                            <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${roleColor}`}>{roleText}</span>
                        </div>
                        <button
                            onClick={() => { setIsModalOpen(true); setIsOpen(false); }}
                            className="block w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-rose-50 hover:text-rose-600 transition"
                        >
                            <svg className="w-4 h-4 inline mr-2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"/></svg>
                            Logout
                        </button>
                    </div>
                )}

                {/* Logout Confirmation Modal */}
                {isModalOpen && (
                    <Modal 
                        title="Confirm Logout" 
                        onClose={() => setIsModalOpen(false)}
                        onConfirm={onLogout}
                        confirmText="Yes, Log Out"
                    >
                        Are you sure you want to log out of HamsaCare?
                    </Modal>
                )}
            </div>
        );
    };

    const Modal = ({ title, children, onClose, onConfirm, confirmText }) => (
        <div className="fixed inset-0 bg-gray-900 bg-opacity-70 flex justify-center items-center z-50">
            <div className="bg-white p-8 rounded-2xl shadow-2xl max-w-sm w-full transform transition duration-300 scale-100">
                <h3 className="text-xl font-bold text-indigo-700 mb-4 border-b pb-2">{title}</h3>
                <div className="text-gray-700 mb-6">{children}</div>
                <div className="flex justify-end space-x-3">
                    <button
                        onClick={onClose}
                        className="px-4 py-2 border border-gray-300 rounded-xl text-gray-700 hover:bg-gray-100 transition"
                    >
                        Cancel
                    </button>
                    <button
                        onClick={onConfirm}
                        className="px-4 py-2 rounded-xl text-white font-semibold bg-rose-600 hover:bg-rose-700 shadow-md shadow-rose-500/30 transition"
                    >
                        {confirmText}
                    </button>
                </div>
            </div>
        </div>
    );

    const Header = () => {
        const handleLogout = () => {
            if (auth) {
                // Perform Firebase sign out
                signOut(auth);
            }
        };

        return (
            <header className="sticky top-0 z-10 bg-gradient-to-r from-purple-800 to-indigo-800 text-white shadow-xl">
                <div className="max-w-7xl mx-auto px-4 py-4 flex justify-between items-center">
                    <h1 className="text-3xl font-extrabold tracking-tight">HamsaCare</h1>
                    <ProfileDropdown 
                        userEmail={userEmail || 'Guest'}
                        role={role}
                        onLogout={handleLogout}
                    />
                </div>
            </header>
        );
    };

    // --- Student Dashboard Components ---

    const AIChatbot = ({ db, userId }) => {
        const [input, setInput] = useState('');
        const [messages, setMessages] = useState([
            { sender: 'AI', text: "Hello! I'm Hamsa, your AI first-aid support. How are you feeling today and how can I help you?", loading: false }
        ]);
        const [isSending, setIsSending] = useState(false);

        const handleSend = async () => {
            if (!input.trim() || isSending) return;

            const userMessage = input.trim();
            setInput('');
            
            // 1. Add user message
            setMessages(msg => [...msg, { sender: 'User', text: userMessage, loading: false }]);
            setIsSending(true);

            // 2. Add loading AI message
            setMessages(msg => [...msg, { sender: 'AI', text: 'Hamsa is reflecting...', loading: true }]);

            // 3. Call Gemini
            const geminiResponse = await callGeminiChat(userMessage);

            // 4. Update AI message
            setMessages(msg => {
                const updated = [...msg];
                updated[updated.length - 1] = { sender: 'AI', text: geminiResponse, loading: false };
                return updated;
            });
            setIsSending(false);
        };

        const chatWindowRef = React.useRef(null);
        useEffect(() => {
            if (chatWindowRef.current) {
                chatWindowRef.current.scrollTop = chatWindowRef.current.scrollHeight;
            }
        }, [messages]);


        return (
            <div className="bg-white rounded-3xl shadow-2xl p-6 h-full flex flex-col border border-indigo-100">
                <h2 className="text-2xl font-bold text-indigo-700 mb-4 border-b pb-2">AI Triage & Chat</h2>
                
                {/* Message Display */}
                <div ref={chatWindowRef} className="flex-grow custom-scrollbar space-y-4 overflow-y-auto pr-2 mb-4 h-80">
                    {messages.map((msg, index) => (
                        <div key={index} className={`flex ${msg.sender === 'User' ? 'justify-end' : 'justify-start'}`}>
                            <div className={`max-w-xs lg:max-w-md px-4 py-3 rounded-2xl shadow-lg transition duration-300 ${
                                msg.sender === 'User' 
                                    ? 'bg-indigo-500 text-white rounded-br-none' 
                                    : 'bg-teal-100 text-gray-800 rounded-tl-none'
                            }`}>
                                {msg.loading ? (
                                    <div className="animate-pulse">...thinking</div>
                                ) : (
                                    msg.text
                                )}
                            </div>
                        </div>
                    ))}
                </div>

                {/* Input Area */}
                <div className="flex">
                    <input
                        type="text"
                        placeholder="Share how you're feeling..."
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        onKeyPress={(e) => e.key === 'Enter' && handleSend()}
                        className="flex-grow px-4 py-3 border border-gray-300 rounded-l-xl focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition duration-150 shadow-inner"
                        disabled={isSending}
                    />
                    <button
                        onClick={handleSend}
                        className="px-6 py-3 rounded-r-xl text-white font-semibold 
                                   bg-gradient-to-r from-purple-600 to-indigo-600 
                                   hover:from-purple-700 hover:to-indigo-700 transition duration-200 shadow-md"
                        disabled={isSending}
                    >
                        <svg className="w-5 h-5" fill="currentColor" viewBox="0 0 20 20"><path d="M10.894 2.553a1 1 0 00-1.788 0l-7 14a1 1 0 001.169 1.169l7-2-7 2a1 1 0 00.906.333h2.22l-1.685-3.37a1 1 0 011.8-.9l2.8 5.6a1 1 0 001.171.196l7-4a1 1 0 00.414-1.788l-7-4z"/></svg>
                    </button>
                </div>
            </div>
        );
    };
    
    const BookingSystem = ({ db, userId, userEmail }) => {
        const [reason, setReason] = useState('');
        const [datetime, setDatetime] = useState('');
        const [problemDetail, setProblemDetail] = useState('');
        const [message, setMessage] = useState('');
        const [isLoading, setIsLoading] = useState(false);

        const handleSubmit = async () => {
            if (!reason || !datetime || !problemDetail) {
                setMessage('Please fill in all fields.');
                return;
            }
            setIsLoading(true);
            setMessage('');

            try {
                const bookingsCollection = collection(db, `artifacts/${appId}/public/data/bookings`);
                await addDoc(bookingsCollection, {
                    userId: userId,
                    userEmail: userEmail,
                    reason: reason,
                    datetime: datetime,
                    problemDetail: problemDetail,
                    status: 'Pending', // Initial status
                    timestamp: serverTimestamp()
                });
                setMessage('Appointment booked successfully! A counselor will confirm soon.');
                setReason('');
                setDatetime('');
                setProblemDetail('');
            } catch (e) {
                console.error("Error adding document: ", e);
                setMessage('Booking failed. Please check console.');
            } finally {
                setIsLoading(false);
            }
        };

        return (
            <div className="bg-white rounded-3xl shadow-2xl p-6 border border-rose-100">
                <h2 className="text-2xl font-bold text-rose-600 mb-4 border-b pb-2">Confidential Booking</h2>
                <div className="space-y-4">
                    <div>
                        <label className="block text-gray-700 font-medium mb-1">Reason for Session</label>
                        <select 
                            value={reason} 
                            onChange={(e) => setReason(e.target.value)} 
                            className="w-full px-4 py-2 border border-gray-300 rounded-xl shadow-inner focus:ring-rose-500 transition"
                        >
                            <option value="">Select Primary Concern</option>
                            <option value="Anxiety">Anxiety / Worry</option>
                            <option value="Depression">Depression / Low Mood</option>
                            <option value="Academic Stress">Academic Stress / Burnout</option>
                            <option value="Sleep Disorder">Sleep Issues</option>
                            <option value="Social Issues">Social/Relationship Issues</option>
                            <option value="Other">Other</option>
                        </select>
                    </div>

                    <div>
                        <label className="block text-gray-700 font-medium mb-1">Preferred Date & Time</label>
                        <input
                            type="datetime-local"
                            value={datetime}
                            onChange={(e) => setDatetime(e.target.value)}
                            className="w-full px-4 py-2 border border-gray-300 rounded-xl shadow-inner focus:ring-rose-500 transition"
                        />
                    </div>

                    <div>
                        <label className="block text-gray-700 font-medium mb-1">Describe your problem (Confidential)</label>
                        <textarea
                            value={problemDetail}
                            onChange={(e) => setProblemDetail(e.target.value)}
                            rows="3"
                            placeholder="Briefly describe what you'd like to discuss..."
                            className="w-full px-4 py-2 border border-gray-300 rounded-xl shadow-inner focus:ring-rose-500 transition"
                        ></textarea>
                    </div>

                    <button
                        onClick={handleSubmit}
                        disabled={isLoading}
                        className="w-full p-3 text-white font-semibold rounded-xl 
                                   bg-gradient-to-r from-rose-500 to-pink-500 
                                   hover:from-rose-600 hover:to-pink-600 shadow-lg shadow-rose-400/40 transition duration-200 disabled:opacity-50 flex justify-center items-center"
                    >
                        {isLoading ? (
                            <svg className="animate-spin h-5 w-5 mr-3 text-white" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" className="opacity-25"></circle><path fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" className="opacity-75"></path></svg>
                        ) : (
                            'Book Confidential Session'
                        )}
                    </button>
                    {message && <p className={`text-center text-sm font-medium ${message.includes('success') ? 'text-teal-600' : 'text-rose-600'}`}>{message}</p>}
                </div>
            </div>
        );
    };

    const ResourceHub = () => (
        <div className="bg-white rounded-3xl shadow-2xl p-6 border border-teal-100">
            <h2 className="text-2xl font-bold text-teal-600 mb-4 border-b pb-2">Psychoeducational Hub</h2>
            <div className="space-y-3">
                {resourceData.map(resource => (
                    <div key={resource.id} className="p-3 bg-teal-50 rounded-xl border border-teal-200 hover:shadow-md transition duration-200 flex justify-between items-center">
                        <div>
                            <p className="font-semibold text-gray-800">{resource.title}</p>
                            <span className="text-xs text-gray-500">{resource.description}</span>
                        </div>
                        <span className="px-3 py-1 text-xs font-bold rounded-full bg-teal-300 text-teal-900">{resource.type}</span>
                    </div>
                ))}
            </div>
        </div>
    );

    const PeerSupport = ({ db, userId }) => {
        const [postContent, setPostContent] = useState('');
        const [isLoading, setIsLoading] = useState(false);
        const [message, setMessage] = useState('');
        
        const handleSubmitPost = async () => {
            if (!postContent.trim()) return;
            setIsLoading(true);
            setMessage('');

            try {
                const postsCollection = collection(db, `artifacts/${appId}/public/data/peer_posts`);
                await addDoc(postsCollection, {
                    userId: userId, 
                    content: postContent,
                    timestamp: serverTimestamp()
                });
                setPostContent('');
            } catch (e) {
                console.error("Error adding post: ", e);
                setMessage('Failed to post. Check console.');
            } finally {
                setIsLoading(false);
            }
        };

        const displayPosts = useMemo(() => {
            return peerPosts.map(post => ({
                ...post,
                // Display only first 8 characters of user ID for anonymity
                displayId: post.userId ? post.userId.substring(0, 8) : 'Anonymous'
            }));
        }, [peerPosts]);

        return (
            <div className="bg-white rounded-3xl shadow-2xl p-6 border border-indigo-100 h-full flex flex-col">
                <h2 className="text-2xl font-bold text-indigo-700 mb-4 border-b pb-2">Anonymous Peer Support</h2>

                {/* Post Submission */}
                <div className="mb-4 p-4 bg-indigo-50 rounded-xl">
                    <textarea
                        value={postContent}
                        onChange={(e) => setPostContent(e.target.value)}
                        rows="3"
                        placeholder="Share your feelings anonymously. Kindness is mandatory."
                        className="w-full px-3 py-2 border border-indigo-200 rounded-lg shadow-inner focus:ring-indigo-500 transition"
                    ></textarea>
                    <button
                        onClick={handleSubmitPost}
                        disabled={isLoading}
                        className="mt-2 w-full p-2 text-white font-semibold rounded-lg 
                                   bg-indigo-500 hover:bg-indigo-600 shadow-md transition duration-200 disabled:opacity-50"
                    >
                        Post Anonymously
                    </button>
                    {message && <p className="text-sm text-rose-500 mt-2">{message}</p>}
                </div>

                {/* Post Feed */}
                <div className="flex-grow custom-scrollbar space-y-4 overflow-y-auto pr-2">
                    {displayPosts.length === 0 ? (
                        <p className="text-center text-gray-500 italic mt-4">No posts yet. Be the first to share!</p>
                    ) : (
                        displayPosts.map(post => (
                            <div key={post.id} className="p-4 bg-white rounded-xl shadow-lg border border-gray-100">
                                <div className="flex justify-between items-center mb-1 text-sm">
                                    <span className="font-bold text-gray-700">User: {post.displayId}</span>
                                    <span className="text-xs text-gray-500">{post.timestamp}</span>
                                </div>
                                <p className="text-gray-800">{post.content}</p>
                            </div>
                        ))
                    )}
                </div>
            </div>
        );
    };

    const MemeFeed = () => (
        <div className="bg-white rounded-3xl shadow-2xl p-6 border border-purple-100 h-full">
                <h2 className="text-2xl font-bold text-purple-700 mb-4 border-b pb-2">Wellness Meme Scroll</h2>
                <div className="h-[400px] custom-scrollbar overflow-y-auto space-y-6">
                    {memePlaceholders.map((url, index) => (
                        <div key={index} className="w-full bg-gray-50 rounded-xl shadow-lg overflow-hidden">
                            <div className="p-3 flex items-center border-b">
                                <div className="w-8 h-8 rounded-full bg-purple-300 mr-3"></div>
                                <span className="font-semibold text-sm text-gray-700">@CampusHumor_{index + 1}</span>
                            </div>
                            <img 
                                src={url} 
                                alt={`Meme ${index + 1}`} 
                                className="w-full h-auto object-cover" 
                                onError={(e) => { e.target.onerror = null; e.target.src = "https://placehold.co/400x400/cccccc/333333?text=Meme+Load+Error"; }}
                            />
                            <div className="p-3 text-sm text-gray-700">
                                <span className="font-bold">#Wellness</span> #CollegeLife #HamsaCare
                            </div>
                        </div>
                    ))}
                    <p className="text-center text-sm text-gray-500 pt-4">End of Feed</p>
                </div>
            </div>
    );

    const StudentDashboard = () => {
        const [activeTab, setActiveTab] = useState('chat');

        const studentBookings = bookings.filter(b => b.userEmail === userEmail);
        
        return (
            <div className="p-6">
                <div className="max-w-7xl mx-auto">
                    {/* Tab Navigation */}
                    <div className="flex space-x-2 sm:space-x-4 mb-6 p-2 bg-white rounded-xl shadow-inner border border-indigo-100">
                        {['Chat', 'Book', 'Resources', 'Peer', 'Meme', 'History'].map(tab => (
                            <button
                                key={tab}
                                onClick={() => setActiveTab(tab.toLowerCase())}
                                className={`flex-1 p-3 font-semibold rounded-lg transition duration-200 
                                            ${activeTab === tab.toLowerCase() 
                                                ? 'bg-gradient-to-r from-indigo-500 to-purple-500 text-white shadow-lg shadow-indigo-400/40' 
                                                : 'text-gray-600 hover:bg-indigo-50'}`}
                            >
                                {tab}
                            </button>
                        ))}
                    </div>

                    {/* Tab Content */}
                    <div className="mt-6">
                        {activeTab === 'chat' && <AIChatbot db={db} userId={userId} />}
                        {activeTab === 'book' && <BookingSystem db={db} userId={userId} userEmail={userEmail} />}
                        {activeTab === 'resources' && <ResourceHub />}
                        {activeTab === 'peer' && <PeerSupport db={db} userId={userId} />}
                        {activeTab === 'meme' && <MemeFeed />}
                        {activeTab === 'history' && <AppointmentHistory studentBookings={studentBookings} feedback={feedback} diagnosis={diagnosis} />}
                    </div>
                </div>
            </div>
        );
    };

    const AppointmentHistory = ({ studentBookings, feedback, diagnosis }) => {
        const getReport = (bookingId) => diagnosis.find(d => d.bookingId === bookingId);
        const getFeedback = (bookingId) => feedback.find(f => f.bookingId === bookingId);

        return (
            <div className="bg-white rounded-3xl shadow-2xl p-6 border border-indigo-100">
                <h2 className="text-2xl font-bold text-indigo-700 mb-6 border-b pb-2">Your Appointment History</h2>
                <div className="space-y-4">
                    {studentBookings.length === 0 ? (
                        <p className="text-gray-500 italic">No appointments booked yet.</p>
                    ) : (
                        studentBookings.map(booking => {
                            const report = getReport(booking.id);
                            const userFeedback = getFeedback(booking.id);

                            return (
                                <div key={booking.id} className="p-4 rounded-xl border-l-4 border-indigo-400 bg-indigo-50 shadow-md">
                                    <div className="flex justify-between items-start text-sm mb-2">
                                        <span className="font-bold text-indigo-700">{booking.reason}</span>
                                        <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${
                                            booking.status === 'Completed' ? 'bg-teal-300 text-teal-800' : 'bg-yellow-300 text-yellow-800'
                                        }`}>{booking.status}</span>
                                    </div>
                                    <p className="text-xs text-gray-600 mb-2">Scheduled: {new Date(booking.datetime).toLocaleString()}</p>
                                    <p className="text-gray-700 text-sm italic">{booking.problemDetail}</p>

                                    {/* Feedback/Diagnosis Section */}
                                    {booking.status === 'Completed' && (
                                        <div className="mt-3 pt-3 border-t border-indigo-200 space-y-3">
                                            {!userFeedback ? (
                                                <FeedbackForm bookingId={booking.id} db={db} />
                                            ) : (
                                                <div className="bg-white p-3 rounded-lg shadow-inner">
                                                    <p className="font-semibold text-sm">Your Feedback: ⭐ {userFeedback.rating} / 5</p>
                                                    <p className="text-xs text-gray-600">"{userFeedback.comments}"</p>
                                                </div>
                                            )}

                                            {report && (
                                                <div className="bg-white p-3 rounded-lg shadow-inner border border-teal-300">
                                                    <p className="font-bold text-teal-700 text-sm mb-1">Diagnosis Report</p>
                                                    <p className="text-xs font-semibold">{report.summary}</p>
                                                    <ul className="list-disc list-inside text-xs mt-1 text-gray-700">
                                                        {report.recommendations.map((rec, i) => <li key={i}>{rec}</li>)}
                                                    </ul>
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            );
                        })
                    )}
                </div>
            </div>
        );
    };

    const FeedbackForm = ({ bookingId, db }) => {
        const [rating, setRating] = useState(5);
        const [comments, setComments] = useState('');
        const [message, setMessage] = useState('');
        const [isLoading, setIsLoading] = useState(false);

        const handleSubmitFeedback = async () => {
            if (!comments.trim()) {
                setMessage('Please provide a comment.');
                return;
            }
            setIsLoading(true);
            setMessage('');
            try {
                const feedbackCollection = collection(db, `artifacts/${appId}/public/data/feedback`);
                await setDoc(doc(feedbackCollection, bookingId), {
                    bookingId: bookingId,
                    userId: userId,
                    rating: rating,
                    comments: comments,
                    timestamp: serverTimestamp()
                });
                setMessage('Thank you for your feedback!');
            } catch (e) {
                console.error("Error submitting feedback: ", e);
                setMessage('Submission failed.');
            } finally {
                setIsLoading(false);
            }
        };

        return (
            <div className="bg-teal-50 p-4 rounded-xl">
                <p className="font-semibold text-teal-700 mb-2">Session Complete: Provide Feedback</p>
                <div className="mb-2">
                    <label className="block text-xs font-medium text-gray-700">Rating (1-5)</label>
                    <input type="range" min="1" max="5" value={rating} onChange={(e) => setRating(Number(e.target.value))} className="w-full mt-1 accent-teal-500" />
                    <span className="text-sm font-bold text-gray-800">⭐ {rating} / 5</span>
                </div>
                <textarea
                    value={comments}
                    onChange={(e) => setComments(e.target.value)}
                    rows="2"
                    placeholder="Your experience and suggestions..."
                    className="w-full px-3 py-2 border border-teal-200 rounded-lg text-sm"
                ></textarea>
                <button
                    onClick={handleSubmitFeedback}
                    disabled={isLoading}
                    className="mt-2 w-full p-2 text-white font-semibold rounded-lg bg-teal-500 hover:bg-teal-600 transition disabled:opacity-50"
                >
                    Submit Feedback
                </button>
                {message && <p className="text-xs text-teal-600 mt-1">{message}</p>}
            </div>
        );
    };

    // --- Counselor Dashboard Components ---

    const CounselorDashboard = () => {
        const [isDiagnosisModalOpen, setIsDiagnosisModalOpen] = useState(false);
        const [selectedBookingId, setSelectedBookingId] = useState(null);
        
        // Calculate Metrics
        const completedBookings = bookings.filter(b => b.status === 'Completed');
        const pendingBookings = bookings.filter(b => b.status === 'Pending');
        const totalRatings = feedback.reduce((sum, f) => sum + f.rating, 0);
        const avgRating = feedback.length > 0 ? (totalRatings / feedback.length).toFixed(1) : 'N/A';
        const trendAlert = pendingBookings.length > 5 ? 'High Stress Alert!' : 'Stable';

        const openDiagnosisModal = (bookingId) => {
            setSelectedBookingId(bookingId);
            setIsDiagnosisModalOpen(true);
        };

        return (
            <div className="p-6">
                <div className="max-w-7xl mx-auto">
                    <h2 className="text-3xl font-extrabold text-purple-700 mb-6">Administrator Dashboard</h2>

                    {/* Metrics/Analytics */}
                    <div className="grid grid-cols-1 md:grid-cols-4 gap-6 mb-8">
                        <MetricCard title="Pending Appointments" value={pendingBookings.length} color="bg-rose-500" icon="📅" />
                        <MetricCard title="Completed Sessions" value={completedBookings.length} color="bg-teal-500" icon="✅" />
                        <MetricCard title="Average Rating" value={avgRating} color="bg-indigo-500" icon="⭐" />
                        <MetricCard title="Stress Trend" value={trendAlert} color={trendAlert.includes('High') ? 'bg-red-600' : 'bg-green-500'} icon="🚨" />
                    </div>

                    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                        {/* Appointment Management Table (2/3 width) */}
                        <div className="lg:col-span-2">
                            <AppointmentManagementTable 
                                bookings={bookings} 
                                feedback={feedback} 
                                diagnosis={diagnosis} 
                                db={db} 
                                openDiagnosisModal={openDiagnosisModal}
                            />
                        </div>
                        
                        {/* Peer Support Monitor (1/3 width) */}
                        <div className="lg:col-span-1">
                            <PeerMonitor peerPosts={peerPosts} />
                        </div>
                    </div>
                </div>

                {isDiagnosisModalOpen && (
                    <DiagnosisWriter
                        bookingId={selectedBookingId}
                        db={db}
                        onClose={() => setIsDiagnosisModalOpen(false)}
                    />
                )}
            </div>
        );
    };

    const MetricCard = ({ title, value, color, icon }) => (
        <div className={`p-5 rounded-2xl text-white shadow-2xl ${color} transform hover:scale-[1.03] transition duration-300`}>
            <div className="text-3xl font-bold mb-1">{value}</div>
            <p className="text-sm font-semibold opacity-90">{title} <span className="text-xl ml-1">{icon}</span></p>
        </div>
    );

    const PeerMonitor = ({ peerPosts }) => {
        const displayPosts = useMemo(() => {
            // Take only the latest 10 posts for monitoring
            return peerPosts.slice(0, 10).map(post => ({
                ...post,
                displayId: post.userId ? post.userId.substring(0, 8) : 'Anonymous'
            }));
        }, [peerPosts]);

        return (
            <div className="bg-white rounded-3xl shadow-2xl p-6 border border-teal-100 h-full">
                <h3 className="text-2xl font-bold text-teal-700 mb-4 border-b pb-2">Peer Activity Monitor</h3>
                <div className="h-[400px] custom-scrollbar overflow-y-auto space-y-3">
                    {displayPosts.length === 0 ? (
                        <p className="text-center text-gray-500 italic mt-4">No recent peer activity.</p>
                    ) : (
                        displayPosts.map(post => (
                            <div key={post.id} className="p-3 bg-teal-50 rounded-xl shadow-inner text-sm">
                                <p className="font-semibold text-gray-700 truncate">User: {post.displayId}</p>
                                <p className="text-gray-800 mt-1 italic line-clamp-2">{post.content}</p>
                                <span className="text-xs text-gray-500">{post.timestamp}</span>
                            </div>
                        ))
                    )}
                </div>
            </div>
        );
    };
    
    const AppointmentManagementTable = ({ bookings, feedback, diagnosis, db, openDiagnosisModal }) => {
        const handleMarkComplete = async (bookingId) => {
            if (!db) return;
            try {
                const bookingRef = doc(db, `artifacts/${appId}/public/data/bookings`, bookingId);
                await updateDoc(bookingRef, { status: 'Completed' });
                console.log(`Booking ${bookingId} marked as completed.`);
            } catch (e) {
                console.error("Error updating status: ", e);
            }
        };

        const getStatusButton = (booking) => {
            const hasDiagnosis = diagnosis.some(d => d.bookingId === booking.id);
            const hasFeedback = feedback.some(f => f.bookingId === booking.id);
            
            if (booking.status === 'Pending') {
                return (
                    <button 
                        onClick={() => handleMarkComplete(booking.id)}
                        className="px-3 py-1 bg-yellow-500 text-white rounded-full text-xs font-bold hover:bg-yellow-600 transition shadow-md"
                    >
                        Mark Complete
                    </button>
                );
            } else if (booking.status === 'Completed') {
                if (!hasDiagnosis) {
                    return (
                        <button 
                            onClick={() => openDiagnosisModal(booking.id)}
                            className="px-3 py-1 bg-purple-600 text-white rounded-full text-xs font-bold hover:bg-purple-700 transition shadow-md"
                        >
                            Write Diagnosis
                        </button>
                    );
                } else {
                    return (
                        <span className="px-3 py-1 bg-teal-600 text-white rounded-full text-xs font-bold shadow-md">
                            Report Sent {hasFeedback ? '✅' : ' (Awaiting Feedback)'}
                        </span>
                    );
                }
            }
            return null;
        };

        return (
            <div className="bg-white rounded-3xl shadow-2xl p-6 border border-rose-100">
                <h3 className="text-2xl font-bold text-rose-700 mb-4 border-b pb-2">Pending & Active Appointments</h3>
                <div className="overflow-x-auto h-[400px] custom-scrollbar">
                    <table className="min-w-full divide-y divide-gray-200">
                        <thead className="bg-rose-50 sticky top-0">
                            <tr>
                                <th className="px-4 py-2 text-left text-xs font-bold text-gray-600 uppercase tracking-wider">Time</th>
                                <th className="px-4 py-2 text-left text-xs font-bold text-gray-600 uppercase tracking-wider">User Email</th>
                                <th className="px-4 py-2 text-left text-xs font-bold text-gray-600 uppercase tracking-wider">Reason</th>
                                <th className="px-4 py-2 text-left text-xs font-bold text-gray-600 uppercase tracking-wider">Status/Action</th>
                            </tr>
                        </thead>
                        <tbody className="bg-white divide-y divide-gray-100">
                            {bookings.map((booking) => (
                                <tr key={booking.id} className="hover:bg-gray-50 transition duration-150">
                                    <td className="px-4 py-3 whitespace-nowrap text-sm font-medium text-gray-900">{new Date(booking.datetime).toLocaleTimeString()}</td>
                                    <td className="px-4 py-3 whitespace-nowrap text-sm text-gray-600 truncate max-w-[150px]">{booking.userEmail}</td>
                                    <td className="px-4 py-3 whitespace-nowrap text-sm text-gray-600">{booking.reason}</td>
                                    <td className="px-4 py-3 whitespace-nowrap">
                                        {getStatusButton(booking)}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </div>
        );
    };

    const DiagnosisWriter = ({ bookingId, db, onClose }) => {
        const [sessionNotes, setSessionNotes] = useState('');
        const [summary, setSummary] = useState('');
        const [recommendations, setRecommendations] = useState([]);
        const [isLoading, setIsLoading] = useState(false);
        const [isGeminiLoading, setIsGeminiLoading] = useState(false);
        const [message, setMessage] = useState('');

        const handleDraftDiagnosis = async () => {
            if (!sessionNotes.trim()) return;
            setIsGeminiLoading(true);
            setMessage('');

            const result = await callGeminiDiagnosis(sessionNotes);
            
            if (result.summary && result.recommendations) {
                setSummary(result.summary);
                setRecommendations(result.recommendations);
                setMessage('AI draft generated successfully!');
            } else {
                setMessage('AI draft failed. Please write manually.');
            }
            setIsGeminiLoading(false);
        };

        const handleSubmitDiagnosis = async () => {
            if (!summary.trim() || recommendations.length === 0) {
                setMessage('Diagnosis Summary and Recommendations are required.');
                return;
            }
            setIsLoading(true);
            setMessage('');
            try {
                const diagnosisCollection = collection(db, `artifacts/${appId}/public/data/diagnosis`);
                await setDoc(doc(diagnosisCollection, bookingId), {
                    bookingId: bookingId,
                    summary: summary,
                    recommendations: recommendations,
                    timestamp: serverTimestamp()
                });
                setMessage('Diagnosis submitted successfully!');
                onClose();
            } catch (e) {
                console.error("Error submitting diagnosis: ", e);
                setMessage('Submission failed.');
            } finally {
                setIsLoading(false);
            }
        };

        return (
            <Modal title="Write Diagnosis Report" onClose={onClose} onConfirm={handleSubmitDiagnosis} confirmText="Submit Report">
                <div className="space-y-4">
                    <p className="text-sm font-medium text-gray-700">Booking ID: <span className="font-bold text-indigo-600">{bookingId.substring(0, 8)}...</span></p>

                    <div>
                        <label className="block text-sm font-medium text-gray-700 mb-1">Session Notes (Private)</label>
                        <textarea 
                            value={sessionNotes} 
                            onChange={(e) => setSessionNotes(e.target.value)}
                            rows="3" 
                            className="w-full p-2 border rounded-lg text-sm shadow-inner"
                            placeholder="Type raw notes here for AI drafting..."
                        ></textarea>
                        <button 
                            onClick={handleDraftDiagnosis}
                            disabled={isGeminiLoading}
                            className="mt-1 px-3 py-1 bg-purple-500 text-white text-xs rounded-lg hover:bg-purple-600 transition disabled:opacity-50 flex items-center"
                        >
                            {isGeminiLoading ? 'Drafting...' : 'AI Draft Summary'}
                        </button>
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-gray-700 mb-1">Diagnosis Summary (Student Visible)</label>
                        <textarea 
                            value={summary} 
                            onChange={(e) => setSummary(e.target.value)}
                            rows="2" 
                            className="w-full p-2 border rounded-lg text-sm font-semibold border-teal-300"
                            placeholder="e.g., Student exhibits symptoms of mild GAD."
                        ></textarea>
                    </div>
                    
                    <div>
                        <label className="block text-sm font-medium text-gray-700 mb-1">Recommendations (Student Visible)</label>
                        {recommendations.length === 0 && <p className="text-xs text-gray-500">No recommendations yet.</p>}
                        {recommendations.map((rec, index) => (
                            <input 
                                key={index}
                                type="text"
                                value={rec}
                                onChange={(e) => {
                                    const newRecs = [...recommendations];
                                    newRecs[index] = e.target.value;
                                    setRecommendations(newRecs);
                                }}
                                className="w-full p-2 border rounded-lg text-sm mt-1"
                            />
                        ))}
                        <button 
                            onClick={() => setRecommendations([...recommendations, ''])}
                            className="mt-2 px-3 py-1 bg-indigo-500 text-white text-xs rounded-lg hover:bg-indigo-600 transition"
                        >
                            + Add Recommendation
                        </button>
                    </div>

                    {message && <p className={`text-center text-sm font-medium mt-3 ${message.includes('success') ? 'text-teal-600' : 'text-rose-600'}`}>{message}</p>}
                </div>
            </Modal>
        );
    };


    // --- Main Renderer ---
    if (authMode === 'loading') {
        return <div className="flex justify-center items-center h-screen bg-gray-100"><p className="text-xl text-gray-600">Initializing HamsaCare...</p></div>;
    }

    if (authMode === 'error') {
        return (
            <div className="flex justify-center items-center h-screen bg-rose-100 p-8">
                <div className="text-center p-6 bg-white rounded-xl shadow-2xl border border-rose-400">
                    <h1 className="text-2xl font-bold text-rose-700 mb-3">Configuration Error</h1>
                    <p className="text-gray-700">Firebase failed to initialize. Please check that you have replaced the placeholder keys in the **FALLBACK_FIREBASE_CONFIG** object with your actual **Firebase Project Configuration** and try running <code>npm run dev</code> again.</p>
                </div>
            </div>
        );
    }
    
    if (authMode === 'loading_motivational') {
        return <MotivationalLoadingScreen onFinish={() => setAuthMode('main')} />;
    }

    if (authMode === 'signup' || authMode === 'login') {
        return <AuthScreen mode={authMode} setMode={setAuthMode} />;
    }

    return (
        <div className="min-h-screen bg-gradient-to-br from-purple-50 to-teal-50">
            <Header />
            {authMode === 'main' && role === 'Student' && <StudentDashboard />}
            {authMode === 'main' && role === 'Counselor' && <CounselorDashboard />}
        </div>
    );
}

export default App;
