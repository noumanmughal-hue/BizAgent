// Vercel entrypoint: it looks for a root server.js that imports express.
// Local development still runs backend/server.js (npm start).
import 'express';

export { default } from './backend/server.js';
