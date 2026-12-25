/**
 * Parallel AWS story 3.1, criterion 1: the settings of STORAGE_MODE. Without it nothing new is asked;
 * both and s3 name what is missing; the stand-in's address and keys stay on a laptop. Never a value.
 */
const env = require('../config/env');
const { REQUIRED_OK, STAGING_OK } = require('./support/envTestKit.cjs');

const S3 = { S3_REGION: 'ap-south-1', S3_PRIVATE_BUCKET: 'koott-private', S3_PUBLIC_BUCKET: 'koott-public', MEDIA_URL: 'https://media.example.test' };
const STAND_IN = { S3_ENDPOINT: 'http://127.0.0.1:4566', S3_ACCESS_KEY_ID: 'key-value-1', S3_SECRET_ACCESS_KEY: 'key-value-2' };
const names = (vars) => env.check({ ...REQUIRED_OK, ...(vars.KOOTT_ENV === 'staging' && STAGING_OK), ...vars }).map((p) => p.name);
const AWS = { NODE_ENV: 'production', KOOTT_ENV: 'staging', SUPABASE_URL: 'https://files.example.test' };

test('without it, or with supabase, nothing new is needed', () => {
  expect(names({})).toEqual([]);
  expect(names({ STORAGE_MODE: 'supabase' })).toEqual([]);
  expect(env.storageMode({})).toBe('supabase');
});

test('an unknown mode stops koott-b, by name', () => {
  expect(names({ STORAGE_MODE: 'amazon' })).toEqual(['STORAGE_MODE']);
  expect(() => env.storageMode({ STORAGE_MODE: 'amazon' })).toThrow(/STORAGE_MODE/);
  expect(() => env.storageMode({ STORAGE_MODE: 'amazon' })).not.toThrow(/amazon/);
});

test.each(['both', 's3'])('%s needs its region, its buckets and the media address', (STORAGE_MODE) => {
  expect(names({ STORAGE_MODE, ...STAND_IN })).toEqual(['S3_REGION', 'S3_PRIVATE_BUCKET', 'S3_PUBLIC_BUCKET', 'MEDIA_URL']);
  expect(names({ STORAGE_MODE, ...S3, ...STAND_IN })).toEqual([]);
  expect(names({ STORAGE_MODE, ...S3, ...STAND_IN, S3_PUBLIC_BUCKET: 'koott-private' })).toEqual(['S3_PUBLIC_BUCKET']);
  expect(names({ STORAGE_MODE, ...S3, ...STAND_IN, MEDIA_URL: 'http://media.example.test' })).toEqual(['MEDIA_URL']);
});

test('on AWS it signs in as its own task: the stand-in’s settings are refused there in every mode', () => {
  for (const KOOTT_ENV of ['staging', 'production']) {
    expect(names({ ...AWS, KOOTT_ENV, STORAGE_MODE: 'both', ...S3 })).toEqual([]);
    for (const mode of [{}, { STORAGE_MODE: 'both', ...S3 }]) {
      expect(names({ ...AWS, KOOTT_ENV, ...mode, ...STAND_IN })).toEqual(Object.keys(STAND_IN));
      Object.entries(STAND_IN).forEach(([k, v]) => expect(names({ ...AWS, KOOTT_ENV, ...mode, [k]: v })).toEqual([k]));
    }
  }
});

test('on a laptop it takes the stand-in only: never real S3, never someone else’s address', () => {
  for (const vars of [{}, { KOOTT_ENV: 'local' }]) {
    expect(names({ ...vars, STORAGE_MODE: 's3', ...S3 })).toEqual(['S3_ENDPOINT']);
    expect(names({ ...vars, STORAGE_MODE: 's3', ...S3, ...STAND_IN, S3_ENDPOINT: 'https://s3.ap-south-1.amazonaws.com' })).toEqual(['S3_ENDPOINT']);
    expect(names({ ...vars, STORAGE_MODE: 's3', ...S3, S3_ENDPOINT: STAND_IN.S3_ENDPOINT })).toEqual(['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']);
  }
  expect(names({ ...AWS, KOOTT_ENV: 'demo', STORAGE_MODE: 's3', ...S3, S3_ACCESS_KEY_ID: 'x' })).toEqual(['S3_ACCESS_KEY_ID']);
});

test('no problem shows a value, and .env.example keeps the secrets empty', () => {
  const text = env.describe(env.check({ ...REQUIRED_OK, ...AWS, STORAGE_MODE: 'both', ...S3, ...STAND_IN }));
  Object.values({ ...S3, ...STAND_IN }).forEach((v) => expect(text).not.toContain(v));
  expect(env.template()).toMatch(/^S3_SECRET_ACCESS_KEY=$/m);
  expect(env.template()).toMatch(/^STORAGE_MODE=supabase$/m);
});

test('a voice intro at the media address is saved as the one on the site, on a laptop too', () => {
  const { voiceIntroUrlInput } = require('../utils/voiceIntro');
  const url = 'http://127.0.0.1:4566/koott-public/therapist-voice/a.mp3';
  process.env.SUPABASE_URL = 'http://127.0.0.1:54321';
  expect(voiceIntroUrlInput(url).error).toBeTruthy();
  process.env.MEDIA_URL = 'http://127.0.0.1:4566/koott-public';
  expect(voiceIntroUrlInput(url)).toEqual({ value: '/api/images/therapist-voice/a.mp3' });
  expect(voiceIntroUrlInput('http://127.0.0.1:4566/koott-public/blog-images/a.png').error).toBeTruthy();
  delete process.env.MEDIA_URL;
});
