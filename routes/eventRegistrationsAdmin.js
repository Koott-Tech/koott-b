const express = require('express');
const router = express.Router();
const adminController = require('../controllers/adminController');

// ?format=csv&event=&status=&q=: every matching registration as a CSV download (admin redesign Phase 5)
const { csvOr } = require('../utils/csvExport');
const { eventRegistrationsCsv } = require('../utils/adminCsvLists');

router.get('/', csvOr(adminController.getEventRegistrations, eventRegistrationsCsv), adminController.getEventRegistrations);
router.post('/', adminController.createEventRegistration);
router.put('/:registrationId', adminController.updateEventRegistration);
router.delete('/:registrationId', adminController.deleteEventRegistration);

module.exports = router;
