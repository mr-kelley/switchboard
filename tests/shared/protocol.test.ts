import { describe, it, expect } from 'vitest';
import {
  serializeMessage,
  deserializeMessage,
  SequenceCounter,
  type PingMessage,
  type SessionDataMessage,
  type SessionListMessage,
  type ErrorMessage,
  type AuthOkMessage,
  type DaemonUpdateMessage,
  type DaemonUpdateStagedMessage,
  type DaemonUpdateRejectedMessage,
} from '../../src/shared/protocol';

describe('protocol', () => {
  describe('serializeMessage', () => {
    it('serializes a message to JSON', () => {
      const msg: PingMessage = { type: 'ping', seq: 1 };
      const json = serializeMessage(msg);
      const parsed = JSON.parse(json);
      expect(parsed.type).toBe('ping');
      expect(parsed.seq).toBe(1);
    });

    it('serializes complex messages with nested objects', () => {
      const msg: SessionListMessage = {
        type: 'session:list',
        seq: 5,
        sessions: [
          { id: '1', name: 'test', cwd: '/tmp', command: '/bin/bash', pid: 123, status: 'working' },
        ],
      };
      const json = serializeMessage(msg);
      const parsed = JSON.parse(json);
      expect(parsed.sessions).toHaveLength(1);
      expect(parsed.sessions[0].name).toBe('test');
    });
  });

  describe('deserializeMessage', () => {
    it('deserializes valid JSON to a message', () => {
      const json = JSON.stringify({ type: 'ping', seq: 1 });
      const msg = deserializeMessage(json);
      expect(msg.type).toBe('ping');
      expect(msg.seq).toBe(1);
    });

    it('throws on invalid JSON', () => {
      expect(() => deserializeMessage('not json')).toThrow();
    });

    it('throws on missing type field', () => {
      expect(() => deserializeMessage(JSON.stringify({ seq: 1 }))).toThrow('Invalid message');
    });

    it('throws on missing seq field', () => {
      expect(() => deserializeMessage(JSON.stringify({ type: 'ping' }))).toThrow('Invalid message');
    });

    it('throws on non-object input', () => {
      expect(() => deserializeMessage(JSON.stringify('hello'))).toThrow('Invalid message');
    });

    it('throws on null input', () => {
      expect(() => deserializeMessage(JSON.stringify(null))).toThrow('Invalid message');
    });

    it('preserves additional fields', () => {
      const json = JSON.stringify({ type: 'session:data', seq: 3, sessionId: 'abc', data: 'hello' });
      const msg = deserializeMessage(json) as SessionDataMessage;
      expect(msg.sessionId).toBe('abc');
      expect(msg.data).toBe('hello');
    });
  });

  describe('SequenceCounter', () => {
    it('starts at 0', () => {
      const counter = new SequenceCounter();
      expect(counter.current()).toBe(0);
    });

    it('increments monotonically', () => {
      const counter = new SequenceCounter();
      expect(counter.next()).toBe(1);
      expect(counter.next()).toBe(2);
      expect(counter.next()).toBe(3);
    });

    it('current returns the last value from next', () => {
      const counter = new SequenceCounter();
      counter.next();
      counter.next();
      expect(counter.current()).toBe(2);
    });
  });

  describe('message type discriminants', () => {
    it('error message has code and message fields', () => {
      const msg: ErrorMessage = {
        type: 'error',
        seq: 1,
        code: 'SESSION_NOT_FOUND',
        message: 'No such session',
        context: { sessionId: 'abc' },
      };
      const json = serializeMessage(msg);
      const parsed = deserializeMessage(json) as ErrorMessage;
      expect(parsed.code).toBe('SESSION_NOT_FOUND');
      expect(parsed.context?.sessionId).toBe('abc');
    });
  });

  describe('daemon:update (Sprint 28)', () => {
    it('round-trips a daemon:update message with all fields', () => {
      const msg: DaemonUpdateMessage = {
        type: 'daemon:update',
        seq: 7,
        tarball: 'ZmFrZS10YXJiYWxs',
        sha256: 'a'.repeat(64),
        targetVersion: '0.5.0-rc.16',
        targetArch: 'linux-arm64',
      };
      const parsed = deserializeMessage(serializeMessage(msg)) as DaemonUpdateMessage;
      expect(parsed.type).toBe('daemon:update');
      expect(parsed.tarball).toBe('ZmFrZS10YXJiYWxs');
      expect(parsed.sha256).toHaveLength(64);
      expect(parsed.targetVersion).toBe('0.5.0-rc.16');
      expect(parsed.targetArch).toBe('linux-arm64');
    });

    it('daemon:update-staged round-trips', () => {
      const msg: DaemonUpdateStagedMessage = {
        type: 'daemon:update-staged',
        seq: 8,
        version: '0.5.0-rc.16',
      };
      const parsed = deserializeMessage(serializeMessage(msg)) as DaemonUpdateStagedMessage;
      expect(parsed.type).toBe('daemon:update-staged');
      expect(parsed.version).toBe('0.5.0-rc.16');
    });

    it('daemon:update-rejected round-trips with typed reason', () => {
      const msg: DaemonUpdateRejectedMessage = {
        type: 'daemon:update-rejected',
        seq: 9,
        reason: 'checksum-mismatch',
        detail: 'expected abc… got def…',
      };
      const parsed = deserializeMessage(serializeMessage(msg)) as DaemonUpdateRejectedMessage;
      expect(parsed.reason).toBe('checksum-mismatch');
      expect(parsed.detail).toBe('expected abc… got def…');
    });
  });

  describe('auth:ok forward-compat (Sprint 28)', () => {
    it('accepts an auth:ok without arch or rollbackVersion (older daemon)', () => {
      const msg: AuthOkMessage = {
        type: 'auth:ok',
        seq: 1,
        daemonId: 'localhost',
        hostname: 'host',
        version: '0.5.0-rc.15',
      };
      const parsed = deserializeMessage(serializeMessage(msg)) as AuthOkMessage;
      expect(parsed.version).toBe('0.5.0-rc.15');
      expect(parsed.arch).toBeUndefined();
      expect(parsed.rollbackVersion).toBeUndefined();
    });

    it('accepts an auth:ok with arch and rollbackVersion', () => {
      const msg: AuthOkMessage = {
        type: 'auth:ok',
        seq: 1,
        daemonId: 'pi4',
        hostname: 'pi4.lab',
        version: '0.5.0-rc.15',
        arch: 'linux-arm64',
        rollbackVersion: '0.5.0-rc.16',
      };
      const parsed = deserializeMessage(serializeMessage(msg)) as AuthOkMessage;
      expect(parsed.arch).toBe('linux-arm64');
      expect(parsed.rollbackVersion).toBe('0.5.0-rc.16');
    });
  });
});
