# Stripe Identity and Bank Verification System

This application demonstrates a complete integration with Stripe's Identity Verification and Checkout Sessions to handle user identity verification and bank account collection through Stripe's fully hosted flows.

## Features

- **Identity Verification**: Uses Stripe Identity to verify user documents and identity
- **Bank Account Collection**: Uses Stripe Checkout Sessions to collect bank account details on Stripe's hosted pages (no data touches your servers)
- **Webhook Logging**: Captures and logs all Stripe webhook events for verification status updates
- **Fully Hosted Experience**: Both identity verification and bank account collection happen on Stripe's secure hosted pages

## Setup

1. **Install Dependencies**
   ```bash
   npm install
   ```

2. **Configure Environment**
   Update `.env` with your Stripe credentials:
   ```
   STRIPE_SECRET_KEY=sk_test_your_secret_key
   STRIPE_PUBLISHABLE_KEY=pk_test_your_publishable_key
   STRIPE_WEBHOOK_SECRET=whsec_your_webhook_secret
   PORT=3000
   ```

3. **Configure Stripe Webhooks**
   - Go to your Stripe Dashboard → Webhooks
   - Add endpoint: `http://localhost:3000/webhook`
   - Select events:
     - `identity.verification_session.verified`
     - `identity.verification_session.requires_input`
     - `identity.verification_session.processing`
     - `checkout.session.completed`
     - `setup_intent.succeeded`
     - `setup_intent.setup_failed`
     - `payment_method.attached`
     - `payment_method.updated`

## Usage

1. **Start the Server**
   ```bash
   npm run dev
   ```

2. **Access the Application**
   - Home: http://localhost:3000
   - Start Verification: http://localhost:3000/start-verification

3. **Verification Flow**
   1. User visits `/start-verification`
   2. System creates Identity Verification Session and Checkout Session for bank collection
   3. User clicks "Complete Identity Verification" → Redirected to Stripe's hosted identity verification
   4. User completes identity verification on Stripe's secure pages
   5. User clicks "Add Bank Account (Stripe Hosted)" → Redirected to Stripe's hosted bank collection
   6. User enters bank account details on Stripe's secure hosted page (routing number, account number only)
   7. Bank account is automatically verified by Stripe
   8. User is redirected back to your completion page
   9. All events are logged via webhooks to your application

## What Gets Logged

The application logs all verification events including:

- Identity verification session creation and completion
- Identity verification status updates
- Customer creation and setup intent creation
- Bank account (payment method) attachment and updates
- Bank account verification status
- All webhook events from Stripe

## API Endpoints

- `GET /` - Home page
- `GET /start-verification` - Initiates the verification process
- `GET /verification-complete` - Identity verification return URL
- `GET /bank-verification-complete` - Bank account setup return URL
- `GET /check-verification/:customerId` - Check bank account verification status
- `POST /webhook` - Stripe webhook endpoint for logging events

## Security Notes

- Identity verification happens on Stripe's secure hosted pages
- Bank account collection uses Stripe's secure embedded elements
- Your application never handles raw bank account numbers or identity documents
- Bank account verification is handled automatically by Stripe
- All verification status is communicated via secure webhooks
- Webhook signature verification ensures authentic Stripe events

## Key Differences from Express Accounts

- **No Business Information**: Users only need to provide bank account details (routing + account number)
- **No KYC Requirements**: Only identity verification is required, no business documentation
- **Simplified Flow**: Embedded bank account form instead of full Stripe onboarding
- **Payment Methods API**: Uses modern Payment Methods instead of legacy External Accounts
- **Automatic Verification**: Stripe handles bank account verification automatically