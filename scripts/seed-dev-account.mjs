#!/usr/bin/env node
/**
 * Local development seed: one candidate account plus the owner's provider
 * configurations. Safe to rerun: an existing account is reused and existing
 * provider rows keep their credentials and enabled/disabled selections. A
 * reused Google LLM row gains the scorer capability if it is missing.
 *
 * Credentials are read from .env and encrypted with the same AES-256-GCM
 * envelope the application uses. Nothing secret is printed.
 *
 * Usage:
 *   pnpm seed:dev
 *   SEED_EMAIL=you@example.com SEED_PASSWORD='YourPass123!' pnpm seed:dev
 */
import "dotenv/config";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { hash } from "@node-rs/argon2";
import pg from "pg";

const { Client } = pg;

const DATABASE_URL = process.env.DATABASE_URL?.trim();
const MASTER_KEY_BASE64 = process.env.PROVIDER_ENCRYPTION_MASTER_KEY?.trim();
const KEY_VERSION = process.env.PROVIDER_ENCRYPTION_KEY_VERSION?.trim();
const GOOGLE_KEY = process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();
const FISH_KEY = process.env.FISH_AUDIO_API_KEY?.trim();
const ELEVENLABS_KEY = process.env.ELEVENLABS_API_KEY?.trim();

const EMAIL = (process.env.SEED_EMAIL ?? "dev@aimis.dev").trim().toLowerCase();
const PASSWORD = process.env.SEED_PASSWORD ?? "AimisDev2026!";
const DISPLAY_NAME = process.env.SEED_DISPLAY_NAME ?? "Dev Candidate";
const AUDIO_NOTICE_VERSION = "2026-11-30-v2";

// ElevenLabs Voice Library voices are not available on the approved free
// tier. The seed must use a premade/default voice only.
const ELEVENLABS_VOICE_ID = "EXAVITQu4vr4xnSDxMaL"; // Sarah, category "premade"

if (!DATABASE_URL) throw new Error("DATABASE_URL is missing from .env.");
if (!MASTER_KEY_BASE64 || !KEY_VERSION) {
  throw new Error("PROVIDER_ENCRYPTION_MASTER_KEY and PROVIDER_ENCRYPTION_KEY_VERSION are required.");
}
const masterKey = Buffer.from(MASTER_KEY_BASE64, "base64");
if (masterKey.length !== 32 || masterKey.toString("base64") !== MASTER_KEY_BASE64) {
  throw new Error("PROVIDER_ENCRYPTION_MASTER_KEY must be a canonical base64-encoded 32-byte key.");
}
if (!/^[A-Za-z0-9._-]{1,30}$/.test(KEY_VERSION)) {
  throw new Error("PROVIDER_ENCRYPTION_KEY_VERSION must be 1-30 characters of [A-Za-z0-9._-].");
}
if (!GOOGLE_KEY) throw new Error("GOOGLE_GENERATIVE_AI_API_KEY is missing from .env.");
if (!FISH_KEY) throw new Error("FISH_AUDIO_API_KEY is missing from .env.");
if (!ELEVENLABS_KEY) throw new Error("ELEVENLABS_API_KEY is missing from .env.");
if (PASSWORD.length < 8 || !/[A-Za-z]/.test(PASSWORD) || !/[0-9]/.test(PASSWORD)) {
  throw new Error("SEED_PASSWORD must be at least 8 characters and contain a letter and a digit.");
}

/**
 * Fails closed if the chosen ElevenLabs voice is not a premade/default voice.
 * The voice picker uses the same `category === "premade"` rule.
 */
async function assertElevenLabsPremadeVoice() {
  const response = await fetch("https://api.elevenlabs.io/v2/voices?page_size=100", {
    headers: { "xi-api-key": ELEVENLABS_KEY },
  });
  if (!response.ok) {
    throw new Error(`ElevenLabs voice verification failed (${response.status}).`);
  }
  const body = await response.json();
  const voice = (body.voices ?? []).find((entry) => entry.voice_id === ELEVENLABS_VOICE_ID);
  if (!voice || voice.category !== "premade") {
    throw new Error(
      "The selected ElevenLabs voice is not a premade/default voice. Voice Library voices are not allowed.",
    );
  }
}

/** Same envelope format as src/lib/providers/encryption.ts. */
function encryptApiKey(plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v${KEY_VERSION}:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

// The approved reference categories (FR-SETUP-003). The test suite truncates
// this table, so a local seed must restore it for the planner to create an
// interview ("mixed" maps to "general").
const CATEGORIES = [
  {
    code: "general",
    name: "General",
    description: "General interview questions covering motivation, background and fit.",
    order: 1,
  },
  {
    code: "technical",
    name: "Technical",
    description: "Technical interview questions probing role-relevant skills and knowledge.",
    order: 2,
  },
  {
    code: "behavioral",
    name: "Behavioral",
    description: "Behavioral interview questions about past situations and conduct.",
    order: 3,
  },
];

const CONFIGS = [
  {
    providerName: "google",
    capability: "asr",
    apiKey: GOOGLE_KEY,
    capabilities: { asr: { modelId: "gemini-3.5-transcribe-live" } },
    enabled: true,
  },
  {
    providerName: "google",
    capability: "llm",
    apiKey: GOOGLE_KEY,
    capabilities: {
      llm: { modelId: "gemini-3.5-flash-lite" },
      // Feedback needs a scorer; the same approved Gemini model serves it.
      scorer: { modelId: "gemini-3.5-flash-lite" },
    },
    enabled: true,
  },
  {
    providerName: "google",
    capability: "realtime",
    apiKey: GOOGLE_KEY,
    capabilities: { realtime: { modelId: "gemini-3.8-live-extended-thinking" } },
    enabled: true,
  },
  {
    providerName: "fish-audio",
    capability: "tts",
    apiKey: FISH_KEY,
    capabilities: {
      tts: {
        modelId: "s2.1-pro-free",
        // Fish Audio official default voice "Sarah".
        voiceId: "933563129e564b19a115bedd57b7406a",
      },
    },
    enabled: true,
  },
  {
    providerName: "elevenlabs",
    capability: "tts",
    apiKey: ELEVENLABS_KEY,
    capabilities: {
      tts: {
        modelId: "eleven_v3",
        // Premade/default voice only; verified before writing.
        voiceId: ELEVENLABS_VOICE_ID,
      },
    },
    // Stored as the switchable alternative; Fish is the active TTS.
    enabled: false,
  },
];

await assertElevenLabsPremadeVoice();

const client = new Client({ connectionString: DATABASE_URL });
await client.connect();

try {
  await client.query("BEGIN");

  for (const category of CATEGORIES) {
    await client.query(
      `INSERT INTO interview_category
         (category_id, category_code, category_name, description, is_active,
          display_order, created_by_user_id, updated_by_user_id, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, true, $4, NULL, NULL, now(), now())
       ON CONFLICT (category_code) DO NOTHING`,
      [category.code, category.name, category.description, category.order],
    );
  }
  console.log("Ensured interview categories: general, technical, behavioral");

  const existing = await client.query(
    "SELECT user_id FROM user_account WHERE email = $1",
    [EMAIL],
  );
  let userId;
  let createdAccount = false;
  if (existing.rows.length > 0) {
    userId = existing.rows[0].user_id;
    console.log(`Account already exists: ${EMAIL}`);
  } else {
    userId = randomUUID();
    const passwordHash = await hash(PASSWORD);
    await client.query(
      `INSERT INTO user_account
         (user_id, email, password_hash, account_role, active_runtime_mode,
          audio_processing_consent_at, audio_processing_notice_version,
          account_status, created_at, updated_at)
       VALUES ($1, $2, $3, 'candidate', 'custom', now(), $4, 'active', now(), now())`,
      [userId, EMAIL, passwordHash, AUDIO_NOTICE_VERSION],
    );
    createdAccount = true;
    console.log(`Created account: ${EMAIL}`);
  }

  await client.query(
    `INSERT INTO candidate_profile
       (user_id, display_name, skills_json, education_json, experience_json,
        portfolio_links_json, visibility, created_at, updated_at)
     VALUES ($1, $2, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, 'private', now(), now())
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, DISPLAY_NAME],
  );

  await client.query(
    "UPDATE user_account SET active_runtime_mode = 'custom', updated_at = now() WHERE user_id = $1",
    [userId],
  );

  for (const config of CONFIGS) {
    const found = await client.query(
      `SELECT user_provider_configuration_id, capabilities_json, is_enabled
         FROM user_provider_configuration
        WHERE user_id = $1 AND provider_name = $2 AND capabilities_json ? $3
        LIMIT 1`,
      [userId, config.providerName, config.capability],
    );
    if (found.rows.length > 0) {
      const row = found.rows[0];
      const existingCapabilities = row.capabilities_json ?? {};
      // Older seed versions created the Google LLM row without a scorer. Add
      // the missing capability, reusing that row's exact LLM model, but never
      // change its credential or enablement.
      if (config.capabilities.scorer && !existingCapabilities.scorer) {
        const scorerModelId =
          existingCapabilities.llm?.modelId ?? config.capabilities.scorer.modelId;
        await client.query(
          `UPDATE user_provider_configuration
              SET capabilities_json = capabilities_json || $2::jsonb,
                  updated_at = now()
            WHERE user_provider_configuration_id = $1`,
          [
            row.user_provider_configuration_id,
            JSON.stringify({ scorer: { modelId: scorerModelId } }),
          ],
        );
        console.log(
          `Updated: ${config.providerName}/${config.capability} (added scorer: ${scorerModelId})${
            row.is_enabled ? "" : " (row remains inactive)"
          }`,
        );
      } else {
        console.log(`Exists: ${config.providerName}/${config.capability}`);
      }
      continue;
    }

    // Defaults apply only to rows this seed inserts. If an enabled row already
    // serves the capability (for example ElevenLabs instead of Fish), store
    // the new row inactive so the developer's selection is preserved.
    const active = await client.query(
      `SELECT 1
         FROM user_provider_configuration
        WHERE user_id = $1 AND is_enabled AND capabilities_json ? $2
        LIMIT 1`,
      [userId, config.capability],
    );
    const enabled = config.enabled && active.rows.length === 0;
    const envelope = encryptApiKey(config.apiKey);
    await client.query(
      `INSERT INTO user_provider_configuration
         (user_provider_configuration_id, user_id, provider_type, provider_name,
          base_url, encrypted_api_key, encryption_key_version, capabilities_json,
          credential_status, is_enabled, configuration_version, created_at, updated_at)
       VALUES ($1, $2, 'preset', $3, NULL, $4, $5, $6::jsonb, 'valid', $7, 1, now(), now())`,
      [
        randomUUID(),
        userId,
        config.providerName,
        Buffer.from(envelope, "utf8"),
        KEY_VERSION,
        JSON.stringify(config.capabilities),
        enabled,
      ],
    );
    console.log(
      `Created: ${config.providerName}/${config.capability}${enabled ? "" : " (stored, inactive)"}`,
    );
  }

  // Enablement is set only when a row is inserted. Rerunning the seed must not
  // overwrite which configured providers the developer has switched on.

  const finalRows = await client.query(
    `SELECT provider_name, capabilities_json, is_enabled
       FROM user_provider_configuration
      WHERE user_id = $1
      ORDER BY provider_name, created_at`,
    [userId],
  );

  await client.query("COMMIT");

  console.log("\nSeed complete.");
  console.log(
    `  Account: ${EMAIL}${createdAccount ? " (created)" : " (existing, password unchanged)"}`,
  );
  console.log("  Runtime: custom");
  console.log("  Existing enablement choices were preserved; defaults apply only to new rows.");
  const enabledRows = finalRows.rows.filter((row) => row.is_enabled);
  if (enabledRows.length === 0) {
    console.log("  Enabled providers: none");
  } else {
    console.log("  Enabled providers:");
    for (const row of enabledRows) {
      const details = Object.entries(row.capabilities_json ?? {})
        .map(([capability, settings]) => `${capability}=${settings?.modelId ?? "?"}`)
        .join(", ");
      console.log(`    ${row.provider_name}: ${details}`);
    }
  }
  const inactiveCount = finalRows.rows.length - enabledRows.length;
  if (inactiveCount > 0) {
    console.log(`  Inactive provider rows stored: ${inactiveCount}`);
  }
  console.log("\nChange the password or set SEED_PASSWORD before running this on a shared database.");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  throw error;
} finally {
  await client.end();
}
