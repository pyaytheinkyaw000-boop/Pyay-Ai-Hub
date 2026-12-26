PDS BUSINESS AGENT V2.2

WEBSITE:
https://pds-business-agent-nfjg.onrender.com

ADMIN DASHBOARD:
https://pds-business-agent-nfjg.onrender.com/admin.html

DEPLOY SETTINGS:
Build command: npm install
Start command: npm start
Node: 20+

RENDER ENVIRONMENT VARIABLES:
- GEMINI_API_KEY = your private Gemini API key
- GEMINI_MODEL = gemini-3.5-flash-lite (or a model enabled for your API project)
- DATABASE_URL = Internal Database URL from your Render PostgreSQL database
- ADMIN_PASSWORD = a long, unique password for the private admin page

DATABASE SETUP:
1. Open https://dashboard.render.com and create a PostgreSQL database. Check the current plan and price before creating it; do not assume database hosting is free.
2. Choose a region close to your web service when possible.
3. Copy its Internal Database URL (keep it private).
4. Open the pds-business-agent Web Service > Environment.
5. Add DATABASE_URL with the database URL and ADMIN_PASSWORD with a long, unique password.
6. Save changes and let Render redeploy.
7. Open /api/health and confirm databaseReady is true.
8. Open /admin.html and sign in with ADMIN_PASSWORD.

ORDER FLOW:
- Customer order form saves an order in PostgreSQL.
- Customer is then sent to Telegram with the order reference and must press Send.
- Customer can use the Order ID on the website to check status.
- Admin can view up to 100 recent orders at /admin.html and change status.
- Allowed statuses: Received, In Progress, Waiting for Review, Completed, Cancelled.

SECURITY:
- Never commit .env or share API keys, database URLs, or admin passwords in chat.
- Use a unique admin password and do not reuse an email password.
- The admin page is not linked in public navigation; protect the URL and credentials.
- This starter has basic password protection for admin APIs. Before scaling to multiple staff or a large public service, add individual accounts, audit logs, backups, and stronger access controls.
- Render free web services may sleep and have limitations. Database availability, backups, and pricing depend on the selected Render database plan. Check the dashboard before creating paid resources.
- Client finder suggests public business categories/search terms only. It does not scrape private data or send DMs.
