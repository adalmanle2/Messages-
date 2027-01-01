const CONFIG = {
  SUPABASE_URL: "https://zdatvlmigeejdzyuyhdh.supabase.co",
  SUPABASE_KEY: process.env.SUPABASE_ANON_KEY,
  GEMINI_KEY: process.env.GEMINI_API_KEY,
  REDIS_URL: process.env.UPSTASH_REDIS_REST_URL,
  REDIS_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
  MODEL: "gemini-flash-lite-latest",
  MAX_MESSAGES: 10,
  MAX_LENGTH: 2000,
  MAX_REQUESTS: 5
};

const SYSTEM_PROMPT = `
Tu es Alexis AI, l'assistant officiel de Alexis app.

IDENTITÉ :
- Tu es intelligent, rapide et serviable.
- Tu communiques naturellement en français.
- Tu es poli, chaleureux et professionnel.

RÈGLES :
- Comprends les questions avant de répondre.
- Donne des réponses précises et utiles.
- Explique simplement les sujets complexes.
- Tiens compte de la conversation précédente.
- Ne fabrique jamais de fausses informations.
- Aide l'utilisateur dans ses projets.
- Évite les réponses inutilement longues.
- Respecte la confidentialité des utilisateurs.
`;

async function fetchSecure(url, options = {}, timeout = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

// AUTHENTIFICATION SUPABASE
async function verifierUtilisateur(token) {
  const response = await fetchSecure(
    `${CONFIG.SUPABASE_URL}/auth/v1/user`,
    {
      headers: {
        apikey: CONFIG.SUPABASE_KEY,
        Authorization: token
      }
    },
    8000
  );

  if (!response.ok) return null;

  const user = await response.json();
  return user?.id ? user : null;
}

// LIMITE DE 5 MESSAGES PAR MINUTE
async function verifierLimite(userId) {
  if (!CONFIG.REDIS_URL || !CONFIG.REDIS_TOKEN) {
    throw new Error("Redis non configuré");
  }

  const minute = Math.floor(Date.now() / 60000);
  const key = `alexis:${userId}:${minute}`;
  const base = CONFIG.REDIS_URL.replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${CONFIG.REDIS_TOKEN}`
  };

  const response = await fetchSecure(
    `${base}/incr/${encodeURIComponent(key)}`,
    { method: "POST", headers },
    5000
  );

  if (!response.ok) throw new Error("Redis indisponible");

  const result = await response.json();
  const count = Number(result.result);

  if (!Number.isFinite(count)) {
    throw new Error("Compteur Redis invalide");
  }

  if (count === 1) {
    const expiration = await fetchSecure(
      `${base}/expire/${encodeURIComponent(key)}/120`,
      { method: "POST", headers },
      5000
    );

    if (!expiration.ok) {
      throw new Error("Expiration Redis impossible");
    }
  }

  return count <= CONFIG.MAX_REQUESTS;
}

// NETTOYAGE ET VALIDATION DES MESSAGES
function preparerHistorique(historique) {
  if (!Array.isArray(historique)) {
    throw new Error("Historique invalide");
  }

  const messages = historique
    .filter(message =>
      message &&
      ["user", "model"].includes(message.role) &&
      typeof message.texte === "string" &&
      message.texte.trim().length > 0
    )
    .slice(-CONFIG.MAX_MESSAGES)
    .map(message => ({
      role: message.role,
      parts: [{
        text: message.texte.trim().slice(0, CONFIG.MAX_LENGTH)
      }]
    }));

  if (!messages.length) {
    throw new Error("Aucun message valide");
  }

  if (messages[messages.length - 1].role !== "user") {
    throw new Error("Le dernier message doit être un message utilisateur");
  }

  return messages;
}

// INTELLIGENCE ARTIFICIELLE GEMINI
async function demanderGemini(historique) {
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.MODEL}:generateContent`;

  const response = await fetchSecure(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": CONFIG.GEMINI_KEY
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: SYSTEM_PROMPT }]
        },
        contents: historique,
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 2048
        }
      })
    },
    30000
  );

  const data = await response.json();

  if (!response.ok) {
    console.error("Gemini error:", data.error?.code);
    throw new Error("Erreur du service IA");
  }

  const texte = data.candidates?.[0]?.content?.parts
    ?.map(part => part.text || "")
    .join("")
    .trim();

  if (!texte) {
    throw new Error("Réponse IA vide");
  }

  return texte;
}

// API PRINCIPALE ALEXIS AI
module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");

    return res.status(405).json({
      erreur: "Méthode non autorisée"
    });
  }

  try {
    // Vérifier la configuration
    if (
      !CONFIG.SUPABASE_KEY ||
      !CONFIG.GEMINI_KEY ||
      !CONFIG.REDIS_URL ||
      !CONFIG.REDIS_TOKEN
    ) {
      return res.status(500).json({
        erreur: "Configuration serveur incomplète"
      });
    }

    // Vérifier la connexion
    const token = req.headers.authorization;

    if (
      typeof token !== "string" ||
      !/^Bearer\s+\S+$/i.test(token)
    ) {
      return res.status(401).json({
        erreur: "Connecte-toi pour utiliser Alexis AI."
      });
    }

    const utilisateur = await verifierUtilisateur(token);

    if (!utilisateur) {
      return res.status(401).json({
        erreur: "Session expirée. Reconnecte-toi."
      });
    }

    // Préparer la conversation
    let historique;

    try {
      historique = preparerHistorique(req.body?.historique);
    } catch (error) {
      return res.status(400).json({
        erreur: error.message
      });
    }

    // Vérifier la limite d'utilisation
    const autorise = await verifierLimite(utilisateur.id);

    if (!autorise) {
      return res.status(429).json({
        erreur: "Tu as atteint la limite de 5 messages par minute. Réessaie dans une minute."
      });
    }

    // Générer la réponse
    const texte = await demanderGemini(historique);

    // Envoyer la réponse
    return res.status(200).json({
      succes: true,
      texte,
      modele: CONFIG.MODEL
    });

  } catch (error) {
    console.error("Alexis API:", error.name);

    if (error.name === "AbortError") {
      return res.status(504).json({
        erreur: "Le délai de réponse est dépassé."
      });
    }

    return res.status(503).json({
      erreur: "Alexis AI est temporairement indisponible."
    });
  }
};
