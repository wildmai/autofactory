import { eq } from 'drizzle-orm';
import sodium from 'libsodium-wrappers';
import type { DbOrTx } from './client';
import { newId } from './ids';
import { secrets } from './schema';

/** libsodium secretbox (XSalsa20-Poly1305); ciphertext column holds nonce || box. */
export class SecretBox {
  private constructor(private readonly key: Uint8Array) {}

  static async fromBase64(keyB64: string | undefined): Promise<SecretBox> {
    await sodium.ready;
    if (!keyB64) throw new Error('FACTORY_SECRET_KEY is required');
    const key = Buffer.from(keyB64, 'base64');
    if (key.length !== sodium.crypto_secretbox_KEYBYTES) {
      throw new Error(`FACTORY_SECRET_KEY must decode to ${sodium.crypto_secretbox_KEYBYTES} bytes`);
    }
    return new SecretBox(new Uint8Array(key));
  }

  seal(plaintext: string): Buffer {
    const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
    const box = sodium.crypto_secretbox_easy(sodium.from_string(plaintext), nonce, this.key);
    return Buffer.concat([Buffer.from(nonce), Buffer.from(box)]);
  }

  open(ciphertext: Buffer): string {
    const n = sodium.crypto_secretbox_NONCEBYTES;
    const plain = sodium.crypto_secretbox_open_easy(
      new Uint8Array(ciphertext.subarray(n)),
      new Uint8Array(ciphertext.subarray(0, n)),
      this.key,
    );
    return sodium.to_string(plain);
  }
}

export class SecretStore {
  constructor(
    private readonly db: DbOrTx,
    private readonly box: SecretBox,
  ) {}

  /** Creates or rotates the named secret and returns its id. */
  async put(name: string, value: string): Promise<string> {
    const ciphertext = this.box.seal(value);
    const [row] = await this.db
      .insert(secrets)
      .values({ id: newId(), name, ciphertext })
      .onConflictDoUpdate({ target: secrets.name, set: { ciphertext, rotatedAt: new Date() } })
      .returning({ id: secrets.id });
    return row!.id;
  }

  async get(name: string): Promise<string | null> {
    const [row] = await this.db.select().from(secrets).where(eq(secrets.name, name));
    return row ? this.box.open(row.ciphertext) : null;
  }

  async getById(id: string): Promise<string | null> {
    const [row] = await this.db.select().from(secrets).where(eq(secrets.id, id));
    return row ? this.box.open(row.ciphertext) : null;
  }
}
