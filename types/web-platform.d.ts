// Binary Web Crypto export formats return bytes; streaming requests use half duplex.
interface SubtleCrypto {
  exportKey(format: "spki", key: CryptoKey): Promise<ArrayBuffer>;
}

interface RequestInit<Cf = CfProperties> {
  duplex?: "half";
}
