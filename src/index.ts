import Stripe from 'stripe';
import * as dotenv from 'dotenv';
import express from 'express';
import bodyParser from 'body-parser';

dotenv.config();

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: '2025-08-27.basil',
});

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

class StripeVerificationService {
  async createIdentityVerificationSession(userId: string): Promise<Stripe.Identity.VerificationSession> {
    try {
      const verificationSession = await stripe.identity.verificationSessions.create({
        type: 'document',
        metadata: {
          user_id: userId,
        },
        options: {
          document: {
            require_id_number: true,
            require_live_capture: true,
            require_matching_selfie: true,
          },
        },
        return_url: `http://localhost:${PORT}/verification-complete`,
      });

      this.logEvent('identity_verification_session_created', {
        session_id: verificationSession.id,
        user_id: userId,
        status: verificationSession.status,
        url: verificationSession.url
      });
      
      return verificationSession;
    } catch (error) {
      console.error('Error creating identity verification session:', error);
      throw error;
    }
  }

  async getIdentityVerificationStatus(sessionId: string): Promise<Stripe.Identity.VerificationSession> {
    try {
      const session = await stripe.identity.verificationSessions.retrieve(sessionId);
      this.logEvent('identity_verification_status_checked', {
        session_id: sessionId,
        status: session.status,
        verification_result: session.last_verification_report
      });
      return session;
    } catch (error) {
      console.error('Error retrieving identity verification session:', error);
      throw error;
    }
  }

  async createCustomer(userId: string, email: string): Promise<Stripe.Customer> {
    try {
      const customer = await stripe.customers.create({
        email: email,
        metadata: {
          user_id: userId
        }
      });

      this.logEvent('customer_created', {
        customer_id: customer.id,
        user_id: userId,
        email: email
      });
      
      return customer;
    } catch (error) {
      console.error('Error creating customer:', error);
      throw error;
    }
  }


  async createCheckoutSessionForBankAccount(customerId: string): Promise<Stripe.Checkout.Session> {
    try {
      const checkoutSession = await stripe.checkout.sessions.create({
        customer: customerId,
        mode: 'setup',
        payment_method_types: ['acss_debit'],
        payment_method_options: {
          acss_debit: {
            currency: 'cad',
            mandate_options: {
              payment_schedule: 'sporadic',
              transaction_type: 'business',
            },
          },
        },
        success_url: `http://localhost:${PORT}/bank-verification-complete?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `http://localhost:${PORT}/start-verification?canceled=true`,
        metadata: {
          purpose: 'bank_verification'
        }
      });

      this.logEvent('checkout_session_created', {
        session_id: checkoutSession.id,
        customer_id: customerId,
        url: checkoutSession.url
      });
      
      return checkoutSession;
    } catch (error) {
      console.error('Error creating checkout session:', error);
      throw error;
    }
  }

  private logEvent(eventType: string, data: any): void {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] ${eventType.toUpperCase()}:`, JSON.stringify(data, null, 2));
  }

  async getCustomerPaymentMethods(customerId: string): Promise<Stripe.PaymentMethod[]> {
    try {
      const paymentMethods = await stripe.paymentMethods.list({
        customer: customerId,
        type: 'acss_debit'
      });
      
      this.logEvent('customer_payment_methods_retrieved', {
        customer_id: customerId,
        payment_methods_count: paymentMethods.data.length,
        payment_methods: paymentMethods.data.map(pm => ({
          id: pm.id,
          bank_name: pm.acss_debit?.bank_name,
          last4: pm.acss_debit?.last4,
          institution_number: pm.acss_debit?.institution_number,
          transit_number: pm.acss_debit?.transit_number
        }))
      });
      
      return paymentMethods.data;
    } catch (error) {
      console.error('Error retrieving customer payment methods:', error);
      throw error;
    }
  }

  async verifyBankAccount(paymentMethodId: string): Promise<any> {
    try {
      // For Canadian bank accounts, Stripe automatically handles verification
      // We can check the verification status
      const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId);
      
      this.logEvent('bank_account_verification_status', {
        payment_method_id: paymentMethodId,
        bank_name: paymentMethod.acss_debit?.bank_name,
        last4: paymentMethod.acss_debit?.last4,
        institution_number: paymentMethod.acss_debit?.institution_number,
        transit_number: paymentMethod.acss_debit?.transit_number
      });
      
      return paymentMethod;
    } catch (error) {
      console.error('Error verifying bank account:', error);
      throw error;
    }
  }
}

const verificationService = new StripeVerificationService();

// Routes
app.get('/', (req, res) => {
  res.send(`
    <h1>Stripe Identity and Bank Verification</h1>
    <p><a href="/start-verification">Start Identity Verification Process</a></p>
  `);
});

app.get('/start-verification', async (req, res) => {
  try {
    const userId = 'user_' + Date.now();
    const email = 'bradtesting@example.com';
    const canceled = req.query.canceled === 'true';

    // Step 1: Create Identity Verification Session
    const identitySession = await verificationService.createIdentityVerificationSession(userId);
    
    // Step 2: Create Customer for bank verification
    const customer = await verificationService.createCustomer(userId, email);
    
    // Step 3: Create checkout session for hosted bank account collection
    const checkoutSession = await verificationService.createCheckoutSessionForBankAccount(customer.id);

    res.send(`
      <h1>Verification Process Started</h1>
      ${canceled ? '<div style="background: #fee; padding: 10px; border: 1px solid #fcc; margin: 10px 0;">Bank account setup was canceled. You can try again below.</div>' : ''}
      
      <h2>Step 1: Identity Verification</h2>
      <p>Please complete your identity verification on Stripe's secure hosted page:</p>
      <a href="${identitySession.url}" target="_blank" class="btn">Complete Identity Verification</a>
      
      <h2>Step 2: Bank Account Details</h2>
      <p>After completing identity verification, provide your bank account details on Stripe's secure hosted page:</p>
      <a href="${checkoutSession.url}" target="_blank" class="btn">Add Bank Account (Stripe Hosted)</a>
      
      <br><br>
      
      <div style="margin-top: 20px; font-size: 14px; color: #666;">
        <p><strong>Identity Session ID:</strong> ${identitySession.id}</p>
        <p><strong>Customer ID:</strong> ${customer.id}</p>
        <p><strong>Checkout Session ID:</strong> ${checkoutSession.id}</p>
      </div>
      
      <style>
        .btn {
          display: inline-block;
          padding: 12px 24px;
          background: #635bff;
          color: white;
          text-decoration: none;
          border-radius: 6px;
          border: none;
          cursor: pointer;
          margin: 8px;
          font-size: 16px;
          font-weight: 500;
        }
        .btn:hover {
          background: #5a54d4;
        }
        body {
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
          max-width: 800px;
          margin: 0 auto;
          padding: 20px;
        }
      </style>
    `);
  } catch (error) {
    console.error('Error starting verification:', error);
    res.status(500).send('Error starting verification process');
  }
});

app.get('/verification-complete', (req, res) => {
  res.send(`
    <h1>Identity Verification Complete!</h1>
    <p>Your identity verification has been completed.</p>
    <p><a href="/">Return to Home</a></p>
  `);
});

app.get('/bank-verification-complete', async (req, res) => {
  const sessionId = req.query.session_id;
  
  try {
    if (sessionId) {
      // Retrieve the checkout session to get details
      const session = await stripe.checkout.sessions.retrieve(sessionId as string);
      
      verificationService['logEvent']('bank_verification_completed', {
        session_id: sessionId,
        customer_id: session.customer,
        setup_intent_id: session.setup_intent,
        payment_status: session.payment_status
      });
      
      res.send(`
        <h1>Bank Account Setup Complete</h1>
        
        <h3>Session Details:</h3>
        <ul>
          <li><strong>Session ID:</strong> ${sessionId}</li>
          <li><strong>Customer ID:</strong> ${session.customer}</li>
          <li><strong>Setup Intent:</strong> ${session.setup_intent}</li>
          <li><strong>Status:</strong> ${session.payment_status}</li>
        </ul>
        
        <a href="/">Return to Home</a>
        
        <style>
          body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            max-width: 800px;
            margin: 0 auto;
            padding: 20px;
          }
        </style>
      `);
    } else {
      res.send(`
        <h1>Bank Account Setup</h1>
        <p>No session ID provided. Please start the verification process again.</p>
        <p><a href="/start-verification">Start Verification</a></p>
      `);
    }
  } catch (error) {
    console.error('Error retrieving checkout session:', error);
    res.status(500).send('Error processing bank verification completion');
  }
});

app.get('/check-verification/:customerId', async (req, res) => {
  try {
    const { customerId } = req.params;
    const paymentMethods = await verificationService.getCustomerPaymentMethods(customerId);
    
    res.json({
      customer_id: customerId,
      bank_accounts: paymentMethods.map(pm => ({
        id: pm.id,
        bank_name: pm.acss_debit?.bank_name,
        last4: pm.acss_debit?.last4,
        institution_number: pm.acss_debit?.institution_number,
        transit_number: pm.acss_debit?.transit_number
      }))
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to check verification status' });
  }
});

// Webhook endpoint to receive Stripe events
app.post('/webhook', express.raw({type: 'application/json'}), async (req, res) => {
  const sig = req.headers['stripe-signature'] as string;
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET || '');
  } catch (err: any) {
    console.log(`Webhook signature verification failed.`, err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Log the event
  verificationService['logEvent']('stripe_webhook_received', {
    event_type: event.type,
    event_id: event.id,
    data: event.data
  });

  // Handle specific events
  switch (event.type) {
    case 'identity.verification_session.verified':
      console.log('Identity verification completed successfully!');
      verificationService['logEvent']('identity_verification_completed', event.data.object);
      break;
    case 'identity.verification_session.requires_input':
      console.log('Identity verification requires additional input');
      verificationService['logEvent']('identity_verification_requires_input', event.data.object);
      break;
    case 'identity.verification_session.processing':
      console.log('Identity verification is processing');
      verificationService['logEvent']('identity_verification_processing', event.data.object);
      break;
    case 'checkout.session.completed':
      console.log('Checkout session completed (bank account setup)!');
      verificationService['logEvent']('checkout_session_completed', event.data.object);
      break;
    case 'setup_intent.succeeded':
      console.log('Bank account setup completed successfully!');
      verificationService['logEvent']('bank_setup_completed', event.data.object);
      break;
    case 'setup_intent.setup_failed':
      console.log('Bank account setup failed');
      verificationService['logEvent']('bank_setup_failed', event.data.object);
      break;
    case 'payment_method.attached':
      console.log('Payment method (bank account) attached to customer');
      verificationService['logEvent']('payment_method_attached', event.data.object);
      // Automatically verify the bank account
      if (event.data.object.type === 'acss_debit') {
        verificationService.verifyBankAccount(event.data.object.id).catch(console.error);
      }
      break;
    case 'payment_method.updated':
      console.log('Payment method updated');
      verificationService['logEvent']('payment_method_updated', event.data.object);
      break;
    default:
      console.log(`Unhandled event type ${event.type}`);
  }

  res.json({received: true});
});

// Start the server
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`Webhook endpoint: http://localhost:${PORT}/webhook`);
  console.log(`Start verification: http://localhost:${PORT}/start-verification`);
});

export { StripeVerificationService };