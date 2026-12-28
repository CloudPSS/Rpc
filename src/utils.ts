import type { Socket } from 'node:net';
import { FrameDecoder } from './binary.js';

/** Multiplexed requests use a single colon between service and method. */
export function validateServiceName(name: string): void {
    if (!name || typeof name !== 'string' || name.includes(':')) {
        throw new TypeError(`Invalid service name ${String(name)}`);
    }
}

/** A decoder belongs to one socket, including any partial header or frame. */
export function receiveFrames(socket: Socket, maxLength: number, onFrame: (frame: Buffer) => void): void {
    const decoder = new FrameDecoder(maxLength, onFrame);
    socket.on('data', (chunk: Buffer) => {
        try {
            decoder.push(chunk);
        } catch (error) {
            socket.destroy(error as Error);
        }
    });
}
