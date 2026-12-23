const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { authenticateToken } = require('../middleware/auth');
const { 
  validateClientRegistration, 
  validateUserLogin 
} = require('../utils/validation');

// Public routes
router.post('/register/client', validateClientRegistration, authController.register); // Only clients can register
router.post('/login', validateUserLogin, authController.login);
router.post('/google/start', require('../controllers/googleSignInController').start); // GOOGLE_SIGN_IN=direct; else 503
router.post('/google-login', authController.googleLogin); // Google OAuth login
router.post('/forgot-password', authController.sendPasswordResetOTP); // Send password reset OTP
router.post('/reset-password', authController.resetPassword); // Reset password with OTP

// Protected routes
router.get('/profile', authenticateToken, authController.getProfile);
router.put('/profile-picture', authenticateToken, authController.updateProfilePicture);
router.put('/change-password', authenticateToken, authController.changePassword);
// No authenticateToken: logout clears the cookie and answers 200 even for a session that has
// already ended; the controller revokes the session when it still verifies (story 10.2).
router.post('/logout', authController.logout);

module.exports = router;
