const express = require('express');
const router = express.Router();
const { allowRoles } = require('../utils/staffRoles');
const { authenticateToken, requireAdmin, requireSuperAdmin } = require('../middleware/auth');
const {
  getAllBlogs,
  getBlogBySlug,
  getBlogById,
  createBlog,
  updateBlog,
  deleteBlog,
} = require('../controllers/blogController');
const { upload, uploadBlogImage, uploadMultipleBlogImages } = require('../controllers/blogUploadController');

// Public routes
// Public list, cached briefly (cleared by any write — see utils/cache.js)
router.get('/', require('../utils/cache').cachePublic(10 * 60 * 1000), getAllBlogs);
router.get('/slug/:slug', getBlogBySlug);
// Categories and authors as koott.in publishes them (story 15.2, migration 0042)
const blogContent = require('../controllers/blogContentController');
const { cachePublic } = require('../utils/cache');
router.get('/categories', cachePublic(10 * 60 * 1000), blogContent.listCategories);
router.get('/categories/:slug', cachePublic(10 * 60 * 1000), blogContent.getCategory);
router.get('/authors', cachePublic(10 * 60 * 1000), blogContent.listAuthors);
router.get('/authors/:slug', cachePublic(10 * 60 * 1000), blogContent.getAuthor);
// The five blog topics over the categories (story 6.4, Q22; migration 0050)
const blogTopics = require('../controllers/blogTopicsController');
router.get('/topics', cachePublic(10 * 60 * 1000), blogTopics.listTopics);
router.get('/topics/:slug', cachePublic(10 * 60 * 1000), blogTopics.getTopic);

// Admin routes
// A post saved or deleted tells koott-f to drop its cached `blog` reads (story 6.2; AD-8).
const clearsBlog = require('../utils/revalidate').revalidateAfter(['blog']);
router.get('/admin', authenticateToken, allowRoles('marketing'), getAllBlogs); // Get all blogs for admin panel
router.get('/admin/:id', authenticateToken, allowRoles('marketing'), getBlogById);
router.post('/admin', authenticateToken, allowRoles('marketing'), clearsBlog, createBlog);
router.put('/admin/:id', authenticateToken, allowRoles('marketing'), clearsBlog, updateBlog);
router.delete('/admin/:id', authenticateToken, allowRoles('marketing'), clearsBlog, deleteBlog);
// A category's topic (story 6.4): { topic_slug } → { category }; the category URL is unchanged.
router.put('/admin/categories/:slug', authenticateToken, allowRoles('marketing'), clearsBlog, blogContent.updateCategoryTopic);

// Image upload route
router.post('/admin/upload-image', authenticateToken, allowRoles('marketing'), upload.single('image'), uploadBlogImage);

// Multiple images upload route
router.post('/admin/upload-multiple-images', authenticateToken, allowRoles('marketing'), upload.array('images', 10), uploadMultipleBlogImages);


module.exports = router;
