import { getStore } from '@netlify/blobs';
import { createHandler } from '../lib/handler.mjs';

const handler = createHandler(() => getStore({ name: 'ticketdesk', consistency: 'strong' }));

export default async (req, context) => handler(req, context);

export const config = { path: '/api/*' };
