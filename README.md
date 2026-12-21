# FamExpenseTracker

A personal finance management application that automatically
imports FamApp transaction emails and provides expense tracking,
budgeting and shared expense management.

## Features

- Automated Gmail transaction synchronization
- Transaction history, search and filtering
- Expense categories and payment notes
- Equal and custom expense splitting
- Outstanding balances and repayment matching
- Personal spending analytics
- Monthly category budgets
- Android background push notifications
- Responsive dark-mode web and Android interfaces

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React Native, Expo |
| Backend | Node.js, Express.js |
| Database | PostgreSQL, Neon |
| Integration | Gmail API, Google OAuth 2.0 |
| Notifications | Expo Push Service, Firebase Cloud Messaging |
| Deployment | Vercel, Expo EAS Build |

## Architecture

Gmail API -> Express Backend -> PostgreSQL
                           -> Expo Push Service -> Android

React Native Android App -> Express REST API
React Native Web App -> Vercel API Proxy -> Express REST API

## Security

Designed for personal, single-user use.
Gmail permissions are read-only.
API access requires a private access key.
Credentials and financial records are excluded from source control.

## Setup

Install Node.js and run npm ci separately in the backend
and mobile directories.

Configure your own PostgreSQL database and the variables
listed in backend/.env.example.

For Android builds, configure your own Firebase project,
google-services.json and Expo EAS credentials.

Update the API URL in mobile/App.js and deploy/web-vercel.json
to match your backend deployment.

## Project Status

Web application and standalone Android APK deployed.
Gmail synchronization and manual background notification
delivery verified.

## Disclaimer

Independent personal finance project.
Not affiliated with or endorsed by FamApp.

Developed with AI-assisted programming and manual testing
by Neelisetty Venkata Sai Bharadwaj.

## Live Application

[Open FamExpenseTracker](https://famexpense-tracker.vercel.app)

Personal application. Access key required.
