import { StorageClient } from "@supabase/storage-js";
import { z } from "zod";

/** Storage for the original files (HTML, PDF). Modules depend on this interface. */
export interface FileStorage {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  /** Deletes several files; missing keys are ignored. */
  remove(keys: readonly string[]): Promise<void>;
}

const storageEnvSchema = z.object({
  SUPABASE_URL: z.url(),
  SUPABASE_SECRET_KEY: z.string().min(1),
  STORAGE_BUCKET: z.string().min(1).default("pages"),
});

export type StorageEnv = z.infer<typeof storageEnvSchema>;

/**
 * Storage configuration, separate from the general one: only the processes that save files (the
 * worker) need the secret key, not the API.
 */
export function loadStorageEnv(
  source: Record<string, string | undefined> = process.env,
): StorageEnv {
  const parsed = storageEnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Configurazione dello storage non valida:\n${issues.join("\n")}`);
  }
  return parsed.data;
}

/** How many keys to delete per request. */
const REMOVE_BATCH = 100;

/**
 * Adapter for Supabase Storage. It uses the secret key, so use it on the server side only.
 * The bucket is private: files are never reachable from a public URL.
 */
export async function createSupabaseFileStorage(env: StorageEnv): Promise<FileStorage> {
  const client = new StorageClient(`${env.SUPABASE_URL}/storage/v1`, {
    apikey: env.SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
  });

  const existing = await client.getBucket(env.STORAGE_BUCKET);
  if (existing.error) {
    const created = await client.createBucket(env.STORAGE_BUCKET, { public: false });
    // Another process may have created it in the meantime: check again before failing.
    if (created.error && (await client.getBucket(env.STORAGE_BUCKET)).error) {
      throw new Error(`Bucket "${env.STORAGE_BUCKET}" non disponibile: ${created.error.message}`);
    }
  } else if (existing.data.public) {
    throw new Error(`Il bucket "${env.STORAGE_BUCKET}" è pubblico: deve essere privato`);
  }

  const bucket = client.from(env.STORAGE_BUCKET);
  return {
    async put(key, body, contentType) {
      // upsert: a new attempt after an error can rewrite the same file without failing.
      const { error } = await bucket.upload(key, body, { contentType, upsert: true });
      if (error) throw new Error(`Upload di ${key} fallito: ${error.message}`);
    },
    async get(key) {
      const { data, error } = await bucket.download(key);
      if (error) throw new Error(`Download di ${key} fallito: ${error.message}`);
      return new Uint8Array(await data.arrayBuffer());
    },
    async remove(keys) {
      for (let i = 0; i < keys.length; i += REMOVE_BATCH) {
        const { error } = await bucket.remove(keys.slice(i, i + REMOVE_BATCH));
        if (error) throw new Error(`Cancellazione di file fallita: ${error.message}`);
      }
    },
  };
}
