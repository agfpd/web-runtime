import { test, expect } from 'bun:test'
import { recordingFormats, recorderMatches } from '../client/voice/formats.mjs'

test('prefer a defined codec over a container with an unknown default', () => {
  const supported = (...types) => ({isTypeSupported: type => types.includes(type)})
  const mp4='audio/mp4', aac=mp4+';codecs=mp4a.40.2', opus='audio/webm;codecs=opus'
  expect(recordingFormats(supported(mp4, opus, aac),false)).toEqual([aac,opus,mp4])
  expect(recordingFormats(supported(mp4, opus),false)).toEqual([opus,mp4])
  expect(recordingFormats(supported(mp4, opus),true)).toEqual([opus,mp4])
  expect(recordingFormats(supported('audio/ogg;codecs=opus'),false)).toEqual([])
  expect(recordingFormats({},false)).toEqual([mp4])
  expect(recorderMatches(aac,'audio/mp4; codecs="mp4a.40.2"')).toBe(true)
  expect(recorderMatches(mp4,'audio/mp4;codecs=opus')).toBe(false)
  expect(recorderMatches(opus,'audio/webm; codecs=opus')).toBe(true)
  expect(recorderMatches(opus,'audio/mp4')).toBe(false)
  expect(recorderMatches(opus,'')).toBe(true)
})
