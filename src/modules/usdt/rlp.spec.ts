import { keccak_256 } from '@noble/hashes/sha3';
import { secp256k1 } from '@noble/curves/secp256k1';
import { decodeRlp, encodeRlp, type RlpValue } from './rlp';

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

describe('encodeRlp', () => {
  it('matches the Ethereum byte-string and list examples', () => {
    expect(hex(encodeRlp(text('dog')))).toBe('83646f67');
    expect(hex(encodeRlp([text('cat'), text('dog')]))).toBe('c88363617483646f67');
    expect(hex(encodeRlp(new Uint8Array()))).toBe('80');
    expect(hex(encodeRlp([]))).toBe('c0');
    expect(hex(encodeRlp(0n))).toBe('80');
    expect(hex(encodeRlp(15n))).toBe('0f');
    expect(hex(encodeRlp(1024n))).toBe('820400');
  });

  it('matches the EIP-155 signing payload and the signed raw transaction', () => {
    const to = Buffer.from('35'.repeat(20), 'hex');
    const value = 0x0de0b6b3a7640000n;
    const unsigned = [9n, 0x04a817c800n, 0x5208n, to, value, new Uint8Array(), 1n, 0n, 0n];
    const payload = encodeRlp(unsigned);
    expect(hex(payload)).toBe(
      'ec098504a817c800825208943535353535353535353535353535353535353535880de0b6b3a764000080018080',
    );
    expect(hex(keccak_256(payload))).toBe(
      'daf5a779ae972f972197303d7b574746c7ef83eadac0f2791ad23db92e4c8e53',
    );

    const signature = secp256k1.sign(keccak_256(payload), Buffer.from('46'.repeat(32), 'hex'), {
      lowS: true,
    });
    expect(signature.recovery).toBe(0);
    const signed = encodeRlp([...unsigned.slice(0, 6), 37n, signature.r, signature.s]);
    expect(hex(signed)).toBe(
      'f86c098504a817c800825208943535353535353535353535353535353535353535880de0b6b3a76400008025a028ef61340bd939bc2195fe537567866003e1a15d3c71ff63e1590620aa636276a067cbe9d8997f761aecb703304b3800ccf555c9f3dc64214b297fb1966a3b6d83',
    );

    const decoded = asList(decodeRlp(signed));
    expect(hex(asBytes(decoded[3]))).toBe('35'.repeat(20));
    expect(asBigint(decoded[6])).toBe(37n);
    expect(asBigint(decoded[4])).toBe(value);
  });
});

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function asList(value: RlpValue): RlpValue[] {
  if (Array.isArray(value)) return value;
  throw new Error('expected RLP list');
}

function asBytes(value: RlpValue | undefined): Uint8Array {
  if (value instanceof Uint8Array) return value;
  throw new Error('expected RLP bytes');
}

function asBigint(value: RlpValue | undefined): bigint {
  const bytes = asBytes(value);
  if (bytes.length === 0) return 0n;
  return BigInt(`0x${hex(bytes)}`);
}
