import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { SimpleRequest } from '../build.ts'
import { DEFAULT_REQUEST, buildEdid } from '../build.ts'
import { decodeCta } from '../edid/cta861.ts'
import { decodeEdid } from '../edid/decode.ts'
import { encodeEdid } from '../edid/encode.ts'
import { DEFAULT_SIGNAL } from '../link.ts'
import type { SignalOptions } from '../link.ts'

/**
 * The fixtures are EDIDs Analog Way's EDID Editor v3.0.20 (macOS) wrote, each
 * from its wizard with the defaults (RGB 10-bit, BT.709, 2-channel LPCM),
 * 2026-12-13. `hdmi_3840x1080_50_rb_field.bin` is the one that worked on site
 * where this tool's RB v2, no-CTA build of the same mode did not; it differs
 * from `hdmi_3840x1080_50_rb.bin` only in byte 20 (a different bit depth was
 * picked).
 */
const fixture = (name: string) => [...readFileSync(new URL(`./fixtures/analog-way/${name}`, import.meta.url))]

const req = (o: Omit<Partial<SimpleRequest>, 'signal'> & { signal?: Partial<SignalOptions> }): SimpleRequest => ({
  ...DEFAULT_REQUEST,
  name: 'Test',
  compat: 'analog-way',
  ...o,
  signal: { ...DEFAULT_SIGNAL, bpc: 10, ...o.signal },
})

const bytesOf = (r: SimpleRequest) => {
  const built = buildEdid(r)
  return { built, bytes: [...encodeEdid(built.edid)] }
}

/** DTD bytes that carry the timing: clock, active, blanking, porches, sync. Not the image size or flags. */
const timingBytes = (b: number[]) => b.slice(0x36, 0x36 + 12)
/** DTD flags without the stereo bits (6, 5 and 0), which the AW editor sets at random. */
const syncFlags = (b: number[]) => b[0x36 + 17] & 0x9e
/** Range descriptor: tag, offsets, the four rate limits; then the clock, then the timing-support byte. */
const rangeLimits = (b: number[]) => b.slice(0x48, 0x48 + 9)
const rangeClock10MHz = (b: number[]) => b[0x48 + 9]
const rangeSupport = (b: number[]) => b[0x48 + 10]

/**
 * 4K60 is asked for at 8 bits: the AW file claims 10-bit RGB over a TMDS link,
 * which needs 667 MHz and HDMI 2.0 stops at 600. This mode refuses that (see
 * the FRL test below), so the fixture is matched at the depth a link can carry.
 */
const CASES: { file: string; r: Omit<Partial<SimpleRequest>, 'signal'> & { signal?: Partial<SignalOptions> }; standard: string; clockMHz: number }[] = [
  { file: 'hdmi_3840x1080_50_rb.bin', r: { hActive: 3840, vActive: 1080, refreshHz: 50 }, standard: 'cvt-rb', clockMHz: 221.2 },
  { file: 'hdmi_3840x1080_50_rb_field.bin', r: { hActive: 3840, vActive: 1080, refreshHz: 50 }, standard: 'cvt-rb', clockMHz: 221.2 },
  { file: 'hdmi_3840x2160_60_rb.bin', r: { hActive: 3840, vActive: 2160, refreshHz: 60, standard: 'cvt-rb', signal: { bpc: 8 } }, standard: 'cvt-rb', clockMHz: 533.28 },
  { file: 'hdmi_2560x1440_50_cvt.bin', r: { hActive: 2560, vActive: 1440, refreshHz: 50, standard: 'cvt' }, standard: 'cvt', clockMHz: 256.43 },
  { file: 'hdmi_1080p60_vic16.bin', r: { hActive: 1920, vActive: 1080, refreshHz: 60 }, standard: 'cta', clockMHz: 148.5 },
  { file: 'dp_3840x1080_50_rb.bin', r: { hActive: 3840, vActive: 1080, refreshHz: 50, plug: 'displayport' }, standard: 'cvt-rb', clockMHz: 221.2 },
]

describe('Analog Way compatibility mode against the AW EDID Editor', () => {
  for (const c of CASES) {
    describe(c.file, () => {
      const aw = fixture(c.file)
      const { built, bytes } = bytesOf(req(c.r))

      it('resolves to the timing standard the AW editor used', () => {
        expect(built.resolvedStandard).toBe(c.standard)
      })

      it('is a valid two-block EDID, checksums and all', () => {
        expect(bytes.length).toBe(256)
        expect(decodeEdid(bytes).issues.filter((i) => i.severity === 'error')).toEqual([])
      })

      it('has the identical detailed timing', () => {
        expect(timingBytes(bytes)).toEqual(timingBytes(aw))
        expect(syncFlags(bytes)).toBe(syncFlags(aw))
        expect(bytes[0x36 + 17] & 0x61).toBe(0) // and no stereo
      })

      it('has the same EDID version, gamma and feature byte', () => {
        expect(bytes.slice(0x12, 0x14)).toEqual(aw.slice(0x12, 0x14))
        expect(bytes[0x17]).toBe(aw[0x17])
        expect(bytes[0x18]).toBe(aw[0x18])
      })

      it('has the same range limits, with the clock rounded up rather than to nearest', () => {
        expect(rangeLimits(bytes)).toEqual(rangeLimits(aw))
        expect(rangeSupport(bytes)).toBe(rangeSupport(aw))
        expect(rangeClock10MHz(bytes) * 10).toBeGreaterThanOrEqual(c.clockMHz)
        expect(Math.abs(rangeClock10MHz(bytes) - rangeClock10MHz(aw))).toBeLessThanOrEqual(1)
      })

      it('has the same CTA extension blocks', () => {
        expect(bytes[126]).toBe(1)
        const ours = decodeCta(bytes.slice(128))
        const theirs = decodeCta(aw.slice(128))
        expect(ours.revision).toBe(theirs.revision)
        expect(ours.basicAudio).toBe(theirs.basicAudio)
        expect(ours.ycbcr444).toBe(theirs.ycbcr444)
        expect(ours.ycbcr422).toBe(theirs.ycbcr422)
        expect(ours.audioDescriptors).toEqual(theirs.audioDescriptors)
        expect(ours.videoDescriptors).toEqual(theirs.videoDescriptors)
        expect(ours.detailedTimings).toEqual([])
        expect(!!ours.hdmiVsdb).toBe(!!theirs.hdmiVsdb)
        expect(!!ours.hdmiForumVsdb).toBe(!!theirs.hdmiForumVsdb)
        if (theirs.hdmiVsdb && ours.hdmiVsdb) {
          if ((c.r.signal?.bpc ?? 10) === 10) expect(ours.hdmiVsdb.deepColor30).toBe(theirs.hdmiVsdb.deepColor30)
          expect(ours.hdmiForumVsdb!.scdcPresent).toBe(theirs.hdmiForumVsdb!.scdcPresent)
          // AW states the bare pixel clock; this states the 10-bit TMDS rate, and caps the 1.4 field at 340.
          expect(ours.hdmiVsdb.maxTmdsClockMHz).toBeLessThanOrEqual(340)
          expect(ours.hdmiVsdb.maxTmdsClockMHz).toBeGreaterThanOrEqual(Math.min(340, theirs.hdmiVsdb.maxTmdsClockMHz))
        }
      })
    })
  }
})

describe('Analog Way compatibility mode, by rule', () => {
  it('times a non-VIC mode as RB v1, where the default profile picks RB v2', () => {
    const mode = { hActive: 3840, vActive: 1080, refreshHz: 50 }
    expect(buildEdid(req(mode)).resolvedStandard).toBe('cvt-rb')
    expect(buildEdid(req({ ...mode, compat: 'none' })).resolvedStandard).toBe('cvt-rb2')
  })

  it('reproduces the on-site failure and its fix', () => {
    // The EDID that did not work: default profile, 8-bit RGB, no CTA block at all.
    const plain = bytesOf(req({ hActive: 3840, vActive: 1080, refreshHz: 50, compat: 'none', signal: { bpc: 8 } })).bytes
    expect(plain.length).toBe(128)
    const fixed = bytesOf(req({ hActive: 3840, vActive: 1080, refreshHz: 50, signal: { bpc: 8 } })).bytes
    expect(fixed.length).toBe(256)
    expect(timingBytes(fixed)).toEqual(timingBytes(fixture('hdmi_3840x1080_50_rb_field.bin')))
  })

  it('zeroes the Forum TMDS rate at or below 340 MHz and states it above', () => {
    const low = decodeCta(bytesOf(req({ hActive: 3840, vActive: 1080, refreshHz: 50 })).bytes.slice(128))
    expect(low.hdmiForumVsdb!.maxTmdsCharacterRateMHz).toBe(0)
    expect(low.hdmiVsdb!.maxTmdsClockMHz).toBe(280) // 221.2 MHz x 10/8, up to the 5 MHz step
    const high = decodeCta(bytesOf(req({ hActive: 3840, vActive: 2160, refreshHz: 60, standard: 'cvt-rb', signal: { bpc: 8 } })).bytes.slice(128))
    expect(high.hdmiForumVsdb!.maxTmdsCharacterRateMHz).toBe(535)
    expect(high.hdmiVsdb!.maxTmdsClockMHz).toBe(340)
  })

  it('gives the screen the mode’s aspect', () => {
    const b = bytesOf(req({ hActive: 3840, vActive: 1080, refreshHz: 50 })).bytes
    expect([b[0x15], b[0x16]]).toEqual([96, 27])
  })

  it('falls back to the ordinary build, and says so, for a mode that needs FRL', () => {
    const r = buildEdid(req({ hActive: 3840, vActive: 2160, refreshHz: 120, signal: { bpc: 10 } }))
    expect(r.notes.some((n) => n.startsWith('Not built the Analog Way way'))).toBe(true)
    expect(r.edid.revision).toBe(4)
  })
})
