import Stripe from 'stripe';
import * as dotenv from 'dotenv';
import express from 'express';
import bodyParser from 'body-parser';
import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import sharp from 'sharp';

dotenv.config();

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: '2025-08-27.basil',
});

// Restricted API key for file access (read-only)
const stripeRestricted = new Stripe(process.env.STRIPE_RESTRICTED_KEY || process.env.STRIPE_SECRET_KEY!, {
  apiVersion: '2025-08-27.basil',
});

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Path to watermark image
const WATERMARK_PATH = path.join(__dirname, '..', 'assets', 'watermark.png');

/**
 * Apply repeating, angled, grayscale watermark pattern to an image buffer
 * @param imageBuffer - Original image buffer
 * @returns Buffer with watermark pattern applied
 */
async function applyWatermark(imageBuffer: Buffer): Promise<Buffer> {
  try {
    // Check if watermark file exists
    if (!fs.existsSync(WATERMARK_PATH)) {
      console.warn(`Watermark not found at ${WATERMARK_PATH}, returning original image`);
      return imageBuffer;
    }

    // Get original image metadata
    const image = sharp(imageBuffer);
    const metadata = await image.metadata();
    const { width = 800, height = 600 } = metadata;

    // Configuration for repeating watermark pattern
    const WATERMARK_SIZE = Math.floor(Math.min(width, height) * 0.15); // 15% of smallest dimension
    const WATERMARK_ANGLE = -30; // Angle in degrees (negative for counter-clockwise)
    const SPACING_X = WATERMARK_SIZE * 2; // Horizontal spacing between watermarks
    const SPACING_Y = WATERMARK_SIZE * 1.5; // Vertical spacing between watermarks
    const OPACITY = 0.3; // 30% opacity (0.0 to 1.0)

    // Load and prepare watermark: convert to grayscale, resize, rotate, and set opacity
    const preparedWatermark = await sharp(WATERMARK_PATH)
      .resize(WATERMARK_SIZE, WATERMARK_SIZE, {
        fit: 'inside',
        withoutEnlargement: false,
        background: { r: 0, g: 0, b: 0, alpha: 0 }
      })
      .grayscale() // Convert to grayscale
      .toBuffer();

    // Get actual watermark dimensions after resize
    const wmMetadata = await sharp(preparedWatermark).metadata();
    const wmWidth = wmMetadata.width || WATERMARK_SIZE;
    const wmHeight = wmMetadata.height || WATERMARK_SIZE;

    // Rotate the watermark
    const rotatedWatermark = await sharp(preparedWatermark)
      .rotate(WATERMARK_ANGLE, {
        background: { r: 0, g: 0, b: 0, alpha: 0 }
      })
      .toBuffer();

    // Get rotated watermark dimensions
    const rotatedMetadata = await sharp(rotatedWatermark).metadata();
    const rotatedWidth = rotatedMetadata.width || wmWidth;
    const rotatedHeight = rotatedMetadata.height || wmHeight;

    // Apply opacity by compositing with a transparent layer
    const watermarkWithOpacity = await sharp(rotatedWatermark)
      .composite([
        {
          input: Buffer.from([255, 255, 255, Math.floor(255 * OPACITY)]),
          raw: {
            width: 1,
            height: 1,
            channels: 4
          },
          tile: true,
          blend: 'dest-in'
        }
      ])
      .toBuffer();

    // Calculate how many watermarks we need to cover the image
    const numColumns = Math.ceil(width / SPACING_X) + 2;
    const numRows = Math.ceil(height / SPACING_Y) + 2;

    // Create array of watermark positions for tiled pattern
    const compositeOperations: any[] = [];
    
    for (let row = -1; row < numRows; row++) {
      for (let col = -1; col < numColumns; col++) {
        // Offset every other row for a brick-like pattern
        const offsetX = (row % 2) * (SPACING_X / 2);
        const left = Math.floor(col * SPACING_X + offsetX - rotatedWidth / 2);
        const top = Math.floor(row * SPACING_Y - rotatedHeight / 2);

        compositeOperations.push({
          input: watermarkWithOpacity,
          top: top,
          left: left,
          blend: 'over'
        });
      }
    }

    // Composite all watermarks onto the original image
    const watermarkedImage = await image
      .composite(compositeOperations)
      .toBuffer();

    const totalWatermarks = compositeOperations.length;
    console.log(`Repeating watermark pattern applied: ${totalWatermarks} watermarks (${numRows} rows × ${numColumns} cols) at ${WATERMARK_ANGLE}° angle`);
    return watermarkedImage;
  } catch (error) {
    console.error('Error applying watermark:', error);
    // Return original image if watermarking fails
    return imageBuffer;
  }
}

// Simple in-memory storage for demonstration (replace with database in production)
interface VerificationRecord {
  userId: string;
  sessionId: string;
  status: string;
  fileIds: {
    selfieFileId?: string;
    documentFrontFileId?: string;
    documentBackFileId?: string;
  };
  createdAt: Date;
}

const verificationRecords: Map<string, VerificationRecord> = new Map();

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

  async getVerificationPhotos(sessionId: string): Promise<{
    selfie?: string;
    documentFront?: string;
    documentBack?: string;
  }> {
    try {
      // Get the file IDs first
      const fileIds = await this.getVerificationFileIds(sessionId);
      
      const photos: {
        selfie?: string;
        documentFront?: string;
        documentBack?: string;
      } = {};

      // Get URLs from file IDs
      if (fileIds.selfieFileId) {
        photos.selfie = await this.getFileUrlFromFileId(fileIds.selfieFileId);
      }

      if (fileIds.documentFrontFileId) {
        photos.documentFront = await this.getFileUrlFromFileId(fileIds.documentFrontFileId);
      }

      if (fileIds.documentBackFileId) {
        photos.documentBack = await this.getFileUrlFromFileId(fileIds.documentBackFileId);
      }

      this.logEvent('verification_photos_retrieved', {
        session_id: sessionId,
        file_ids: fileIds,
        has_selfie: !!photos.selfie,
        has_document_front: !!photos.documentFront,
        has_document_back: !!photos.documentBack
      });

      return photos;
    } catch (error) {
      console.error('Error retrieving verification photos:', error);
      throw error;
    }
  }

  private async downloadFile(url: string, filepath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const file = fs.createWriteStream(filepath);
      https.get(url, (response) => {
        response.pipe(file);
        file.on('finish', () => {
          file.close();
          resolve();
        });
      }).on('error', (err) => {
        fs.unlink(filepath, () => {}); // Delete the file on error
        reject(err);
      });
    });
  }

  async downloadAndSaveVerificationPhotos(sessionId: string, userId: string): Promise<{
    selfie?: string;
    documentFront?: string;
    documentBack?: string;
  }> {
    try {
      // Create directory structure for storing photos
      const baseDir = path.join(process.cwd(), 'verification_photos');
      const userDir = path.join(baseDir, userId);
      
      if (!fs.existsSync(baseDir)) {
        fs.mkdirSync(baseDir, { recursive: true });
      }
      if (!fs.existsSync(userDir)) {
        fs.mkdirSync(userDir, { recursive: true });
      }

      // Get the photo URLs
      const photos = await this.getVerificationPhotos(sessionId);
      const savedFiles: {
        selfie?: string;
        documentFront?: string;
        documentBack?: string;
      } = {};

      // Download and save each photo
      if (photos.selfie) {
        const selfiePath = path.join(userDir, `${sessionId}_selfie.jpg`);
        await this.downloadFile(photos.selfie, selfiePath);
        savedFiles.selfie = selfiePath;
        this.logEvent('selfie_downloaded', { path: selfiePath });
      }

      if (photos.documentFront) {
        const docFrontPath = path.join(userDir, `${sessionId}_document_front.jpg`);
        await this.downloadFile(photos.documentFront, docFrontPath);
        savedFiles.documentFront = docFrontPath;
        this.logEvent('document_front_downloaded', { path: docFrontPath });
      }

      if (photos.documentBack) {
        const docBackPath = path.join(userDir, `${sessionId}_document_back.jpg`);
        await this.downloadFile(photos.documentBack, docBackPath);
        savedFiles.documentBack = docBackPath;
        this.logEvent('document_back_downloaded', { path: docBackPath });
      }

      this.logEvent('verification_photos_saved', {
        user_id: userId,
        session_id: sessionId,
        saved_files: savedFiles
      });

      return savedFiles;
    } catch (error) {
      console.error('Error downloading and saving verification photos:', error);
      throw error;
    }
  }

  async getVerificationFileIds(sessionId: string): Promise<{
    selfieFileId?: string;
    documentFrontFileId?: string;
    documentBackFileId?: string;
  }> {
    try {
      // First, get the verification session
      const session = await stripe.identity.verificationSessions.retrieve(sessionId);
      
      if (!session.last_verification_report) {
        throw new Error('No verification report found for this session');
      }

      // Retrieve the verification report
      const report = await stripe.identity.verificationReports.retrieve(
        session.last_verification_report as string
      );

      console.log('Verification Report:', JSON.stringify(report, null, 2));

      const fileIds: {
        selfieFileId?: string;
        documentFrontFileId?: string;
        documentBackFileId?: string;
      } = {};

      // Get selfie file ID from selfie.selfie
      if (report.selfie && typeof report.selfie === 'object') {
        const selfieData = report.selfie as any;
        if (typeof selfieData.selfie === 'string') {
          fileIds.selfieFileId = selfieData.selfie;
        }
      }

      // Get document file IDs from document.files array
      if (report.document && typeof report.document === 'object') {
        const doc = report.document as any;
        if (Array.isArray(doc.files) && doc.files.length > 0) {
          // First file is usually the front/main document
          fileIds.documentFrontFileId = doc.files[0];
          // If there's a second file, it's usually the back
          if (doc.files.length > 1) {
            fileIds.documentBackFileId = doc.files[1];
          }
        }
      }

      this.logEvent('verification_file_ids_retrieved', {
        session_id: sessionId,
        file_ids: fileIds
      });

      return fileIds;
    } catch (error) {
      console.error('Error retrieving verification file IDs:', error);
      throw error;
    }
  }

  async getFileUrlFromFileId(fileId: string): Promise<string> {
    try {
      // Use restricted key for file access
      const file = await stripeRestricted.files.retrieve(fileId);
      
      if (!file.url) {
        throw new Error('File URL not available');
      }

      return file.url;
    } catch (error) {
      console.error('Error retrieving file URL with restricted key:', error);
      if (error instanceof Stripe.errors.StripeError) {
        console.error(`   Stripe Error Type: ${error.type}`);
        console.error(`   Message: ${error.message}`);
        console.error(`   Code: ${error.code}`);
      }
      throw error;
    }
  }

  async storeVerificationFileIds(sessionId: string, userId: string): Promise<VerificationRecord> {
    try {
      // Get file IDs from verification session
      const fileIds = await this.getVerificationFileIds(sessionId);
      
      // Get session status
      const session = await stripe.identity.verificationSessions.retrieve(sessionId);
      
      // Store in database (using in-memory Map for demo)
      const record: VerificationRecord = {
        userId,
        sessionId,
        status: session.status,
        fileIds,
        createdAt: new Date()
      };
      
      verificationRecords.set(sessionId, record);
      
      this.logEvent('verification_file_ids_stored', {
        session_id: sessionId,
        user_id: userId,
        file_ids: fileIds
      });
      
      return record;
    } catch (error) {
      console.error('Error storing verification file IDs:', error);
      throw error;
    }
  }

  async getStoredVerificationRecord(sessionId: string): Promise<VerificationRecord | null> {
    const record = verificationRecords.get(sessionId);
    return record || null;
  }

  async getAllVerificationPhotosFromRecord(sessionId: string): Promise<{
    selfie?: string;
    documentFront?: string;
    documentBack?: string;
  }> {
    try {
      const record = await this.getStoredVerificationRecord(sessionId);
      
      if (!record) {
        throw new Error('No verification record found for this session');
      }

      const photos: {
        selfie?: string;
        documentFront?: string;
        documentBack?: string;
      } = {};

      // Generate fresh URLs from stored file IDs
      if (record.fileIds.selfieFileId) {
        photos.selfie = await this.getFileUrlFromFileId(record.fileIds.selfieFileId);
      }

      if (record.fileIds.documentFrontFileId) {
        photos.documentFront = await this.getFileUrlFromFileId(record.fileIds.documentFrontFileId);
      }

      if (record.fileIds.documentBackFileId) {
        photos.documentBack = await this.getFileUrlFromFileId(record.fileIds.documentBackFileId);
      }

      this.logEvent('verification_photos_urls_generated', {
        session_id: sessionId,
        has_selfie: !!photos.selfie,
        has_document_front: !!photos.documentFront,
        has_document_back: !!photos.documentBack
      });

      return photos;
    } catch (error) {
      console.error('Error getting verification photos from record:', error);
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
    <h1>Stripe Verification Service Demo</h1>
    <h2>Available Endpoints:</h2>
    <ul>
      <li><a href="/start-verification">Start Verification Process</a></li>
      <li><a href="/all-verifications">View All Stored Verifications</a></li>
      <li><strong>POST /store-verification-files</strong> - Store file IDs after verification</li>
      <li><strong>GET /verification-record/:sessionId</strong> - Get stored verification record</li>
      <li><strong>GET /verification-photos-from-storage/:sessionId</strong> - Get fresh photo URLs</li>
      <li><strong>GET /file-url/:fileId</strong> - Get individual file URL</li>
    </ul>
    
    <h2>File ID Storage Workflow Example:</h2>
    <ol>
      <li>Complete identity verification via <code>/start-verification</code></li>
      <li>Webhook automatically stores file IDs when verification completes</li>
      <li>Retrieve stored record: <code>GET /verification-record/{sessionId}</code></li>
      <li>Get fresh photo URLs anytime: <code>GET /verification-photos-from-storage/{sessionId}</code></li>
    </ol>
    
    <style>
      body { font-family: sans-serif; max-width: 900px; margin: 20px auto; padding: 0 20px; }
      code { background: #f4f4f4; padding: 2px 6px; border-radius: 3px; }
    </style>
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
      <a href="${identitySession.url}" target="_blank" class="btn" onclick="storeSessionId('${identitySession.id}')">Complete Identity Verification</a>
      
      <h2>Step 2: Bank Account Details</h2>
      <p>After completing identity verification, provide your bank account details on Stripe's secure hosted page:</p>
      <a href="${checkoutSession.url}" target="_blank" class="btn">Add Bank Account (Stripe Hosted)</a>
      
      <br><br>
      
      <div style="margin-top: 20px; font-size: 14px; color: #666;">
        <p><strong>Identity Session ID:</strong> <code id="identity-session-id">${identitySession.id}</code> 
          <button onclick="copyToClipboard('${identitySession.id}')" style="margin-left: 10px; padding: 4px 8px; cursor: pointer;">📋 Copy</button>
        </p>
        <p><strong>Customer ID:</strong> ${customer.id}</p>
        <p><strong>Checkout Session ID:</strong> ${checkoutSession.id}</p>
      </div>
      
      <div style="margin-top: 20px; padding: 15px; background: #e3f2fd; border-left: 4px solid #2196f3; border-radius: 4px;">
        <p><strong>After completing verification:</strong></p>
        <p>Visit this link to see your verification details:</p>
        <a href="/verification-complete?session_id=${identitySession.id}" class="btn" style="background: #4caf50;">
          View Verification Results
        </a>
      </div>
      
      <script>
        function storeSessionId(sessionId) {
          localStorage.setItem('last_verification_session_id', sessionId);
        }
        
        function copyToClipboard(text) {
          navigator.clipboard.writeText(text).then(() => {
            alert('Session ID copied to clipboard!');
          });
        }
      </script>
      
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

app.get('/verification-complete', async (req, res) => {
  const sessionId = req.query.session_id as string;
  
  if (!sessionId) {
    return res.send(`
      <h1>Identity Verification Complete!</h1>
      <p>Your identity verification has been completed.</p>
      
      <div style="background: #fff3cd; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #ffc107;">
        <h3>Session ID Required</h3>
        <p>To view your verification details, please provide the session ID:</p>
        
        <div style="margin-top: 15px;">
          <input type="text" id="sessionIdInput" placeholder="Enter session ID (vs_...)" 
                 style="padding: 10px; width: 100%; max-width: 400px; border: 1px solid #ddd; border-radius: 4px; font-family: monospace;">
          <button onclick="goToSession()" 
                  style="background: #2196f3; color: white; padding: 10px 20px; border: none; border-radius: 4px; cursor: pointer; margin-top: 10px;">
            View Verification Details →
          </button>
        </div>
        
        <p style="margin-top: 15px; font-size: 0.9em;">
          Or <a href="/all-verifications" style="color: #2196f3;">view all verifications</a>
        </p>
      </div>
      
      <script>
        // Check localStorage for last session ID
        const lastSessionId = localStorage.getItem('last_verification_session_id');
        if (lastSessionId) {
          document.getElementById('sessionIdInput').value = lastSessionId;
          // Auto-redirect after 2 seconds
          setTimeout(() => {
            window.location.href = '/verification-complete?session_id=' + lastSessionId;
          }, 2000);
        }
        
        function goToSession() {
          const sessionId = document.getElementById('sessionIdInput').value;
          if (sessionId) {
            window.location.href = '/verification-complete?session_id=' + sessionId;
          }
        }
        
        // Allow Enter key to submit
        document.getElementById('sessionIdInput').addEventListener('keypress', function(e) {
          if (e.key === 'Enter') goToSession();
        });
      </script>
      
      <p style="margin-top: 30px;"><a href="/" style="color: #2196f3;">← Return to Home</a></p>
      
      <style>
        body {
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
          max-width: 900px;
          margin: 0 auto;
          padding: 20px;
          line-height: 1.6;
        }
      </style>
    `);
  }

  try {
    // Get verification session directly from Stripe
    const session = await verificationService.getIdentityVerificationStatus(sessionId);
    const record = await verificationService.getStoredVerificationRecord(sessionId);
    
    res.send(`
      <h1>Identity Verification Complete!</h1>
      <p>Your identity verification has been successfully completed.</p>
      
      <div style="background: #e8f5e9; padding: 20px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #4caf50;">
        <h2>Verification Details</h2>
        <p><strong>Session ID:</strong> <code>${sessionId}</code></p>
        <p><strong>Status:</strong> <span style="color: ${session.status === 'verified' ? '#4caf50' : '#ff9800'}; font-weight: bold;">${session.status}</span></p>
        ${session.last_verification_report ? `<p><strong>Report ID:</strong> <code>${session.last_verification_report}</code></p>` : ''}
        ${record ? `
          <p><strong>User ID:</strong> <code>${record.userId}</code></p>
          <p><strong>Stored:</strong> ${record.createdAt.toLocaleString()}</p>
        ` : ''}
      </div>

      ${session.status === 'verified' && session.last_verification_report ? `
        <div style="background: #f5f5f5; padding: 20px; border-radius: 8px; margin: 20px 0;">
          <h2>Access Your Verification Data</h2>
          <p>Click the links below to access your verification information (retrieved directly from Stripe):</p>
          
          <div style="margin: 15px 0;">
            <h3>View & Download Photos</h3>
            <a href="/view-photos/${sessionId}" 
               style="display: inline-block; background: #9c27b0; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px; margin: 5px 5px 5px 0; font-weight: 500;">
              View Photos in Browser
            </a>
            <p style="font-size: 0.9em; color: #666;">See verification photos with clickable download links</p>
          </div>
          
          <div style="margin: 15px 0;">
            <h3>Get Photo URLs</h3>
            <a href="/verification-photos/${sessionId}" 
               style="display: inline-block; background: #4caf50; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px; margin: 5px 0;"
               target="_blank">
              Get Photo URLs (JSON)
            </a>
            <p style="font-size: 0.9em; color: #666;">Get fresh temporary URLs for selfie and document photos</p>
          </div>

          <div style="margin: 15px 0;">
            <h3>View File IDs</h3>
            <a href="/verification-file-ids/${sessionId}" 
               style="display: inline-block; background: #ff9800; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px; margin: 5px 0;"
               target="_blank">
              View File IDs (JSON)
            </a>
            <p style="font-size: 0.9em; color: #666;">See the Stripe file IDs for permanent reference</p>
          </div>

          ${record ? `
            <div style="margin: 15px 0;">
              <h3>View Stored Record</h3>
              <a href="/verification-record/${sessionId}" 
                 style="display: inline-block; background: #2196f3; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px; margin: 5px 0;"
                 target="_blank">
                View Full Stored Record (JSON)
              </a>
              <p style="font-size: 0.9em; color: #666;">See the locally stored session data</p>
            </div>
          ` : ''}
        </div>

        <div style="background: #fff3cd; padding: 15px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #ffc107;">
          <h3>How This Works</h3>
          <ul style="margin: 10px 0;">
            <li>Your verification photos are securely stored with Stripe</li>
            <li>We fetch photos directly from Stripe using your session ID</li>
            <li>Fresh URLs are generated whenever you click the links above</li>
            <li>URLs are temporary and expire after ~1 hour for security</li>
            <li>No webhooks required - data is fetched on-demand from Stripe</li>
          </ul>
        </div>
      ` : session.status === 'processing' ? `
        <div style="background: #e3f2fd; padding: 15px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #2196f3;">
          <p>⏳ Your verification is still being processed by Stripe. Please refresh this page in a few seconds.</p>
          <button onclick="location.reload()" style="background: #2196f3; color: white; padding: 10px 20px; border: none; border-radius: 4px; cursor: pointer;">
            Refresh Page
          </button>
        </div>
      ` : `
        <div style="background: #fff3cd; padding: 15px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #ffc107;">
          <p><strong>Status:</strong> ${session.status}</p>
          <p>Verification is not yet complete. Current status: <strong>${session.status}</strong></p>
          ${session.status === 'requires_input' ? '<p>Please complete the verification process.</p>' : ''}
        </div>
      `}
      
      <p style="margin-top: 30px;"><a href="/" style="color: #2196f3;">← Return to Home</a></p>
      
      <style>
        body {
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
          max-width: 900px;
          margin: 0 auto;
          padding: 20px;
          line-height: 1.6;
        }
        code {
          background: #f4f4f4;
          padding: 2px 6px;
          border-radius: 3px;
          font-family: monospace;
        }
        h2 {
          margin-top: 0;
          color: #333;
        }
        h3 {
          color: #555;
          margin-bottom: 5px;
        }
        a {
          transition: opacity 0.2s;
        }
        a:hover {
          opacity: 0.8;
        }
      </style>
    `);
  } catch (error) {
    console.error('Error loading verification complete page:', error);
    res.send(`
      <h1>Identity Verification Complete!</h1>
      <p>Your identity verification has been completed.</p>
      <p>Session ID: <code>${sessionId}</code></p>
      <p><a href="/">Return to Home</a></p>
    `);
  }
});

app.get('/verification-photos/:sessionId', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const photos = await verificationService.getVerificationPhotos(sessionId);
    
    res.json({
      session_id: sessionId,
      photos: photos
    });
  } catch (error) {
    console.error('Error retrieving verification photos:', error);
    res.status(500).json({ error: 'Error retrieving verification photos' });
  }
});

app.get('/verification-file-ids/:sessionId', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const fileIds = await verificationService.getVerificationFileIds(sessionId);
    
    res.json({
      session_id: sessionId,
      file_ids: fileIds
    });
  } catch (error) {
    console.error('Error retrieving file IDs:', error);
    res.status(500).json({ error: 'Error retrieving file IDs' });
  }
});

app.get('/file-url/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;
    const url = await verificationService.getFileUrlFromFileId(fileId);
    
    res.json({
      file_id: fileId,
      url: url
    });
  } catch (error) {
    console.error('Error retrieving file URL:', error);
    res.status(500).json({ error: 'Error retrieving file URL' });
  }
});

// This uses the restricted key to fetch the file content from Stripe
// and serves it directly to the browser
app.get('/proxy-photo/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;
    
    console.log(`Proxying photo for file: ${fileId}`);
    
    // Use Stripe's files API to get the file content directly
    // The content endpoint requires authentication via the API key
    const contentUrl = `https://files.stripe.com/v1/files/${fileId}/contents`;
    
    console.log(`Fetching file content from Stripe API: ${contentUrl}`);

    // Fetch the actual image content from Stripe's authenticated endpoint
    // Include the restricted API key in the Authorization header
    const imageResponse = await fetch(contentUrl, {
      headers: {
        'Authorization': `Bearer ${process.env.STRIPE_RESTRICTED_KEY || process.env.STRIPE_SECRET_KEY}`
      }
    });
    
    if (!imageResponse.ok) {
      const errorText = await imageResponse.text();
      console.error(`Failed to fetch image: ${imageResponse.status} ${imageResponse.statusText}`);
      console.error(`   Response: ${errorText}`);
      throw new Error(`Failed to fetch image: ${imageResponse.statusText}`);
    }

    // Get the image as a buffer
    const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());
    
    console.log(`Image fetched: ${imageBuffer.byteLength} bytes`);
    
    // Apply watermark to the image
    const watermarkedBuffer = await applyWatermark(imageBuffer);
    
    // Set appropriate headers
    const contentType = imageResponse.headers.get('content-type') || 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=3600'); // Cache for 1 hour
    res.setHeader('Content-Disposition', `inline; filename="${fileId}.jpg"`);
    
    console.log(`Serving watermarked image: ${watermarkedBuffer.byteLength} bytes, type: ${contentType}`);
    
    // Send the watermarked image
    res.send(watermarkedBuffer);
  } catch (error) {
    console.error('Error proxying photo:', error);
    res.status(500).send('Error loading image');
  }
});

app.get('/view-photos/:sessionId', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const fileIds = await verificationService.getVerificationFileIds(sessionId);
    
    res.send(`
      <h1>Verification Photos</h1>
      <p><strong>Session ID:</strong> <code>${sessionId}</code></p>
      
      <div style="margin: 30px 0;">
        ${fileIds.selfieFileId ? `
          <div style="margin-bottom: 40px; padding: 20px; background: #f5f5f5; border-radius: 8px;">
            <h2>Selfie Photo</h2>
            <p><strong>File ID:</strong> <code>${fileIds.selfieFileId}</code></p>
            <a href="/proxy-photo/${fileIds.selfieFileId}" download="selfie.jpg" style="display: inline-block; background: #4caf50; color: white; padding: 10px 20px; text-decoration: none; border-radius: 4px; margin: 10px 5px 10px 0;">
              Download Selfie
            </a>
            <a href="/proxy-photo/${fileIds.selfieFileId}" target="_blank" style="display: inline-block; background: #2196f3; color: white; padding: 10px 20px; text-decoration: none; border-radius: 4px; margin: 10px 0;">
              View in New Tab
            </a>
            <div style="margin-top: 20px;">
              <img src="/proxy-photo/${fileIds.selfieFileId}" style="max-width: 100%; max-height: 500px; border: 2px solid #ddd; border-radius: 8px;" alt="Selfie">
            </div>
          </div>
        ` : '<p>No selfie photo available</p>'}
        
        ${fileIds.documentFrontFileId ? `
          <div style="margin-bottom: 40px; padding: 20px; background: #f5f5f5; border-radius: 8px;">
            <h2>Document Photo</h2>
            <p><strong>File ID:</strong> <code>${fileIds.documentFrontFileId}</code></p>
            <a href="/proxy-photo/${fileIds.documentFrontFileId}" download="document.jpg" style="display: inline-block; background: #4caf50; color: white; padding: 10px 20px; text-decoration: none; border-radius: 4px; margin: 10px 5px 10px 0;">
              Download Document
            </a>
            <a href="/proxy-photo/${fileIds.documentFrontFileId}" target="_blank" style="display: inline-block; background: #2196f3; color: white; padding: 10px 20px; text-decoration: none; border-radius: 4px; margin: 10px 0;">
              View in New Tab
            </a>
            <div style="margin-top: 20px;">
              <img src="/proxy-photo/${fileIds.documentFrontFileId}" style="max-width: 100%; max-height: 500px; border: 2px solid #ddd; border-radius: 8px;" alt="Document">
            </div>
          </div>
        ` : '<p> No document photo available</p>'}
        
        ${fileIds.documentBackFileId ? `
          <div style="margin-bottom: 40px; padding: 20px; background: #f5f5f5; border-radius: 8px;">
            <h2>📄 Document Back</h2>
            <p><strong>File ID:</strong> <code>${fileIds.documentBackFileId}</code></p>
            <a href="/proxy-photo/${fileIds.documentBackFileId}" download="document_back.jpg" style="display: inline-block; background: #4caf50; color: white; padding: 10px 20px; text-decoration: none; border-radius: 4px; margin: 10px 5px 10px 0;">
              Download Document Back
            </a>
            <a href="/proxy-photo/${fileIds.documentBackFileId}" target="_blank" style="display: inline-block; background: #2196f3; color: white; padding: 10px 20px; text-decoration: none; border-radius: 4px; margin: 10px 0;">
              View in New Tab
            </a>
            <div style="margin-top: 20px;">
              <img src="/proxy-photo/${fileIds.documentBackFileId}" style="max-width: 100%; max-height: 500px; border: 2px solid #ddd; border-radius: 8px;" alt="Document Back">
            </div>
          </div>
        ` : ''}
      </div>
      
      <div style="background: #e8f5e9; padding: 15px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #4caf50;">
        <p><strong>Secure Image Delivery:</strong></p>
        <p>Images are securely fetched from Stripe using a restricted API key and proxied through this server.</p>
        <p>This ensures proper authentication and access control.</p>
      </div>
      
      <p><a href="/verification-complete?session_id=${sessionId}" style="color: #2196f3;">← Back to Verification Details</a></p>
      <p><a href="/" style="color: #2196f3;">← Return to Home</a></p>
      
      <style>
        body {
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
          max-width: 1000px;
          margin: 0 auto;
          padding: 20px;
          line-height: 1.6;
        }
        code {
          background: #f4f4f4;
          padding: 2px 6px;
          border-radius: 3px;
          font-family: monospace;
          font-size: 0.9em;
        }
        h1 {
          color: #333;
        }
        h2 {
          color: #555;
          margin-top: 0;
        }
      </style>
    `);
  } catch (error) {
    console.error('Error viewing photos:', error);
    res.status(500).send(`
      <h1>Error Loading Photos</h1>
      <p>Could not load verification photos. Error: ${(error as Error).message}</p>
      <p><a href="/">Return to Home</a></p>
    `);
  }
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
      // Automatically store verification file IDs (recommended approach)
      const sessionData = event.data.object as any;
      if (sessionData.id && sessionData.metadata?.user_id) {
        verificationService.storeVerificationFileIds(
          sessionData.id,
          sessionData.metadata.user_id
        ).catch(err => {
          console.error('Failed to auto-store verification file IDs:', err);
        });
      }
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
});

export { StripeVerificationService };