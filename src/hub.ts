import type { ServerResponse } from "node:http";
import { eventID } from "./ids.ts";

export interface OcEvent {
	id: string;
	created: number;
	type: string;
	location?: { directory: string };
	data: unknown;
	durable?: { aggregateID: string; seq: number; version: number };
}

/** Fan-out for the `GET /api/event` stream. Every browser tab gets every event, like OpenCode. */
export class Hub {
	private clients = new Set<ServerResponse>();

	subscribe(response: ServerResponse): () => void {
		this.clients.add(response);
		return () => this.clients.delete(response);
	}

	get size(): number {
		return this.clients.size;
	}

	/** Ends every SSE stream so a closing server is not held open by keep-alive event connections. */
	closeAll(): void {
		for (const client of this.clients) {
			try {
				client.end();
			} catch {
				// Already closed.
			}
		}
		this.clients.clear();
	}

	publish(event: OcEvent): void {
		const body = `data: ${JSON.stringify(event)}\n\n`;
		for (const client of this.clients) {
			try {
				client.write(body);
			} catch {
				this.clients.delete(client);
			}
		}
	}
}

/** Builds the OpenCode event envelope; `durable` keeps the shape the web client expects for session events. */
export function makeEvent(input: {
	type: string;
	data: unknown;
	directory?: string;
	aggregateID?: string;
	seq?: number;
	version?: number;
}): OcEvent {
	const event: OcEvent = { id: eventID(), created: Date.now(), type: input.type, data: input.data };
	if (input.directory) event.location = { directory: input.directory };
	if (input.aggregateID && input.seq !== undefined)
		event.durable = { aggregateID: input.aggregateID, seq: input.seq, version: input.version ?? 1 };
	return event;
}
