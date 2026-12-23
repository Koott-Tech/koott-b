const { supabaseAdmin } = require('../config/supabase');
const storageService = require('../utils/storage'); // blog image helpers (were utils/storageService.js)
const { 
  processStructuredContent: processContent, 
  validateStructuredContent, 
  calculateReadingTime,
  extractImagesFromContent 
} = require('../utils/blogContentProcessor');
const { postExtras } = require('./blogContentController');
const { articleFieldsFrom } = require('../utils/blogArticleFields');
const { selectOptional, isUnknownColumn } = require('../utils/optionalColumns');
const { searchTerm, ilikeAny } = require('../utils/searchTerm');

// The live feed's guid of a post (story 8.2): null = written here, so the feed gives it a new id.
// Without 0062 the id is unknown and the field is left out, or every old post would look new.
const wixPostId = (blog) => ('wix_post_id' in blog ? { wix_post_id: blog.wix_post_id || null } : {});

// Helper function for consistent error responses
const errorResponse = (message, error = null, statusCode = 500) => ({
  success: false,
  message,
  error,
  statusCode
});

// Helper function for consistent success responses
const successResponse = (message, data = null) => ({
  success: true,
  message,
  data
});


// Generate slug from title
const generateSlug = (title) => {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .trim('-');
};

// Get all blog posts
const getAllBlogs = async (req, res) => {
  try {
    const { page = 1, limit = 10, status = 'published', search = '', fields = 'card' } = req.query;
    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 200);
    const offset = (pageNum - 1) * limitNum;
    // ?editors_pick=true (story 6.4): only flagged published posts, newest first.
    const editorsPick = req.query.editors_pick === 'true';

    // Lists show cards, so they get card fields only; the article body (content /
    // structured_content, ~5 KB a post) and SEO fields come with ?fields=full. This used
    // to select * and ignore `limit`, sending every published post (~1 MB) to show 3–6 cards.
    const CARD_FIELDS = ['id', 'slug', 'title', 'excerpt', 'featured_image_url', 'author_name', 'status', 'tags', 'categories', 'read_time_minutes', 'created_at', 'updated_at', 'published_at'];

    const build = (columns) => {
      // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
      let query = supabaseAdmin
        .from('blogs')
        .select(columns);
      query = editorsPick
        ? query.order('published_at', { ascending: false, nullsFirst: false }).order('created_at', { ascending: false })
        : query.order('created_at', { ascending: false });
      query = query.order('id').range(offset, offset + limitNum - 1);

      // Filter by status
      if (status && status !== 'all') {
        query = query.eq('status', status);
      }

      // Search functionality
      if (searchTerm(search)) {
        query = query.or(ilikeAny(['title', 'content', 'excerpt'], searchTerm(search)));
      }

      // For public access, only show published blogs
      if (!req.user || req.user.role === 'client' || editorsPick) {
        query = query.eq('status', 'published');
      }
      if (editorsPick) query = query.eq('is_editors_pick', true);
      return query;
    };

    // is_editors_pick comes with migration 0050; before it, cards answer false and the
    // editors-pick list is empty. wix_post_id comes with 0062; before it, no post has the field.
    const readCards = async () => {
      const all = await selectOptional(build, [...CARD_FIELDS, 'is_editors_pick'], ['wix_post_id'], '0062');
      return isUnknownColumn(all.error) ? selectOptional(build, CARD_FIELDS, ['is_editors_pick'], '0050') : all;
    };
    let { data: blogs, error } = fields === 'full' ? await build('*') : await readCards();
    const pickColumnMissing = editorsPick && isUnknownColumn(error);
    if (pickColumnMissing) {
      blogs = [];
      error = null;
    }
    
    if (error) throw error;

    // Get total count for pagination
    let countQuery = supabaseAdmin
      .from('blogs')
      .select('*', { count: 'exact', head: true })
      .eq(status && status !== 'all' ? 'status' : 'id', status && status !== 'all' ? status : '*');
    if (editorsPick) countQuery = countQuery.eq('status', 'published').eq('is_editors_pick', true);
    const { count } = pickColumnMissing ? { count: 0 } : await countQuery;

    // Transform blog data
    const formattedBlogs = blogs.map(blog => ({
      ...blog,
      featured_image_url: blog.featured_image_url || null, // no cover → pages show none, not the logo
      tags: blog.tags || [],
      read_time_minutes: blog.read_time_minutes || 5,
      is_editors_pick: blog.is_editors_pick === true, // story 6.4 (false before 0050)
      ...wixPostId(blog),
    }));

    res.json(successResponse('Blogs retrieved successfully', {
      blogs: formattedBlogs,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: count || formattedBlogs.length,
        totalPages: Math.ceil((count || formattedBlogs.length) / limitNum)
      }
    }));
  } catch (error) {
    console.error('Error fetching blogs:', error);
    res.status(500).json(errorResponse('Failed to fetch blogs'));
  }
};

// Get blog by slug (public)
const getBlogBySlug = async (req, res) => {
  try {
    const { slug } = req.params;

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: blog, error } = await supabaseAdmin
      .from('blogs')
      .select('*')
      .eq('slug', slug)
      .eq('status', 'published')
      .single();

    if (error) {
      if (error.code === 'PGRST116') {
        return res.status(404).json(errorResponse('Blog post not found'));
      }
      throw error;
    }

    // Increment view count
    await supabaseAdmin
      .from('blogs')
      .update({ view_count: (blog.view_count || 0) + 1 })
      .eq('id', blog.id);

    // Additive (story 15.2): the author's public profile and the categories as slugs + labels.
    const extras = await postExtras(blog);

    res.json(successResponse('Blog retrieved successfully', {
      ...blog,
      featured_image_url: blog.featured_image_url || null, // no cover → pages show none, not the logo
      tags: blog.tags || [],
      author: extras.author,
      category_refs: extras.category_refs,
      // Story 6.4: the reviewer in the author's shape (or null), the flag and the key points.
      verified_by: extras.verified_by,
      ...wixPostId(blog),
      is_editors_pick: blog.is_editors_pick === true,
      key_points: Array.isArray(blog.key_points) ? blog.key_points : [],
    }));
  } catch (error) {
    console.error('Error fetching blog:', error);
    res.status(500).json(errorResponse('Failed to fetch blog'));
  }
};

// Get blog by ID (admin/superadmin only)
const getBlogById = async (req, res) => {
  try {
    const { id } = req.params;

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: blog, error } = await supabaseAdmin
      .from('blogs')
      .select('*')
      .eq('id', id)
      .single();

    if (error) {
      if (error.code === 'PGRST116') {
        return res.status(404).json(errorResponse('Blog post not found'));
      }
      throw error;
    }

    res.json(successResponse('Blog retrieved successfully', {
      ...blog,
      tags: blog.tags || []
    }));
  } catch (error) {
    console.error('Error fetching blog:', error);
    res.status(500).json(errorResponse('Failed to fetch blog'));
  }
};

// Create new blog post (admin/superadmin only)
const createBlog = async (req, res) => {
  try {
    const {
      title,
      slug: providedSlug,
      excerpt,
      content,
      structured_content,
      featured_image_url,
      content_images = [],
      author_name,
      status = 'draft',
      tags = [],
      categories = [],
      meta_keywords = [],
      read_time_minutes: incomingReadTime,
      seo_title,
      seo_description,
      focus_keyword,
      canonical_url
    } = req.body;

    if (!title || (!content && !structured_content)) {
      return res.status(400).json(errorResponse('Title and content (or structured_content) are required'));
    }

    // Verified by, Editor's pick, Key points (story 6.4): checked before anything is written.
    const article = await articleFieldsFrom(req.body);
    if (article.error) return res.status(400).json(errorResponse(article.error));

    // Use provided slug or generate from title
    let slug = providedSlug ? generateSlug(providedSlug) : generateSlug(title);
    
    // Check if slug already exists
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: existingBlog } = await supabaseAdmin
      .from('blogs')
      .select('slug')
      .eq('slug', slug)
      .single();

    // If slug exists, append a number
    if (existingBlog) {
      let counter = 1;
      let newSlug = `${slug}-${counter}`;
      
      while (true) {
        const { data: slugCheck } = await supabaseAdmin
          .from('blogs')
          .select('id')
          .eq('slug', newSlug)
          .maybeSingle();
        if (!slugCheck) break;
        counter++;
        newSlug = `${slug}-${counter}`;
      }
      slug = newSlug;
    }

    const published_at = status === 'published' ? new Date().toISOString() : null;

    let computedReadTime = incomingReadTime;

    // Process structured content if provided (only when non-empty; empty array is valid when content is HTML)
    let processedStructuredContent = null;
    if (structured_content && Array.isArray(structured_content) && structured_content.length > 0) {
      // Validate structured content only when we have blocks
      const validation = validateStructuredContent(structured_content);
      if (!validation.isValid) {
        return res.status(400).json(errorResponse('Invalid structured content', validation.errors));
      }
      
      processedStructuredContent = processContent(structured_content);
      
      // Calculate reading time if not provided
      if (!computedReadTime) {
        computedReadTime = calculateReadingTime(processedStructuredContent);
      }
    }

    // Process content images
    let processedContentImages = [];
    if (content_images && Array.isArray(content_images)) {
      processedContentImages = content_images.filter(img => img && img.src);
    }

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: blog, error } = await supabaseAdmin
      .from('blogs')
      .insert([{
        title,
        slug,
        excerpt,
        content,
        structured_content: processedStructuredContent,
        featured_image_url,
        content_images: processedContentImages,
        author_id: req.user.id,
        author_name: author_name || req.user.name || 'Admin',
        status,
        published_at,
        tags: Array.isArray(tags) ? tags : [],
        categories: Array.isArray(categories) ? categories : [],
        meta_keywords: Array.isArray(meta_keywords) ? meta_keywords : [],
        read_time_minutes: computedReadTime || 5,
        // A post with no search title of its own falls back to its headline,
        // which is what the editor's preview shows.
        seo_title: seo_title || title,
        seo_description: seo_description || excerpt || null,
        focus_keyword: focus_keyword || null,
        canonical_url: canonical_url || null,
        view_count: 0,
        ...article.fields,
      }])
      .select('*')
      .single();

    if (error) throw error;

    res.status(201).json(successResponse('Blog created successfully', {
      ...blog,
      tags: blog.tags || [],
      structured_content: blog.structured_content || [],
      content_images: blog.content_images || []
    }));
  } catch (error) {
    console.error('Error creating blog:', error);
    res.status(500).json(errorResponse('Failed to create blog'));
  }
};

// Update blog post (admin/superadmin only)
const updateBlog = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      title,
      slug,
      excerpt,
      content,
      structured_content,
      featured_image_url,
      content_images,
      author_name,
      status,
      tags,
      categories,
      meta_keywords,
      read_time_minutes,
      // The editor has collected these all along — with character counters and
      // a search preview — and the API dropped them, so a search title typed in
      // the admin was quietly lost on save.
      seo_title,
      seo_description,
      focus_keyword,
      canonical_url
    } = req.body;

    // Check if blog exists
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: existingBlog, error: fetchError } = await supabaseAdmin
      .from('blogs')
      .select('*')
      .eq('id', id)
      .single();

    if (fetchError) {
      if (fetchError.code === 'PGRST116') {
        return res.status(404).json(errorResponse('Blog post not found'));
      }
      throw fetchError;
    }

    // Verified by, Editor's pick, Key points (story 6.4): only the keys the body sends.
    const article = await articleFieldsFrom(req.body);
    if (article.error) return res.status(400).json(errorResponse(article.error));

    let published_at = existingBlog.published_at;

    // Handle status change to published
    if (status === 'published' && existingBlog.status !== 'published') {
      published_at = new Date().toISOString();
    } else if (status !== 'published') {
      published_at = null;
    }

    const updateData = {
      updated_at: new Date().toISOString()
    };

    if (title) {
      updateData.title = title;
      // If title changed and no slug provided, regenerate slug
      if (!slug && title !== existingBlog.title) {
        let newSlug = generateSlug(title);
        // Check if slug already exists (excluding current blog)
        const { data: slugExists } = await supabaseAdmin
          .from('blogs')
          .select('id')
          .eq('slug', newSlug)
          .neq('id', id)
          .maybeSingle();
        
        if (slugExists) {
          let counter = 1;
          let finalSlug = `${newSlug}-${counter}`;
          let checkResult = await supabaseAdmin.from('blogs').select('id').eq('slug', finalSlug).neq('id', id).maybeSingle();
          while (checkResult.data) {
            counter++;
            finalSlug = `${newSlug}-${counter}`;
            checkResult = await supabaseAdmin.from('blogs').select('id').eq('slug', finalSlug).neq('id', id).maybeSingle();
          }
          newSlug = finalSlug;
        }
        updateData.slug = newSlug;
      }
    }
    // Allow manual slug updates
    if (slug !== undefined && slug !== null && slug !== '') {
      const normalizedSlug = generateSlug(slug);
      // Check if slug already exists (excluding current blog)
      const { data: slugExists } = await supabaseAdmin
        .from('blogs')
        .select('id')
        .eq('slug', normalizedSlug)
        .neq('id', id)
        .maybeSingle();
      
      if (slugExists) {
        return res.status(400).json(errorResponse('Slug already exists. Please choose a different one.'));
      }
      updateData.slug = normalizedSlug;
    }
    if (excerpt !== undefined) updateData.excerpt = excerpt;
    if (content) updateData.content = content;
    if (structured_content !== undefined) {
      if (structured_content && Array.isArray(structured_content) && structured_content.length > 0) {
        // Validate structured content only when we have blocks
        const validation = validateStructuredContent(structured_content);
        if (!validation.isValid) {
          return res.status(400).json(errorResponse('Invalid structured content', validation.errors));
        }
        
        updateData.structured_content = processContent(structured_content);
        
        // Recalculate reading time if structured content is updated
        if (!read_time_minutes) {
          updateData.read_time_minutes = calculateReadingTime(updateData.structured_content);
        }
      } else {
        // Empty array or null: allow (e.g. when using HTML content only)
        updateData.structured_content = null;
      }
    }
    if (featured_image_url !== undefined) updateData.featured_image_url = featured_image_url;
    if (content_images !== undefined) {
      updateData.content_images = content_images && Array.isArray(content_images) 
        ? content_images.filter(img => img && img.src)
        : [];
    }
    if (author_name) updateData.author_name = author_name;
    if (status) updateData.status = status;
    if (tags !== undefined) updateData.tags = Array.isArray(tags) ? tags : [];
    if (categories !== undefined) updateData.categories = Array.isArray(categories) ? categories : [];
    if (meta_keywords !== undefined) updateData.meta_keywords = Array.isArray(meta_keywords) ? meta_keywords : [];
    if (read_time_minutes !== undefined) updateData.read_time_minutes = read_time_minutes;
    if (seo_title !== undefined) updateData.seo_title = seo_title || null;
    if (seo_description !== undefined) updateData.seo_description = seo_description || null;
    if (focus_keyword !== undefined) updateData.focus_keyword = focus_keyword || null;
    if (canonical_url !== undefined) updateData.canonical_url = canonical_url || null;
    Object.assign(updateData, article.fields);
    
    updateData.published_at = published_at;

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: blog, error } = await supabaseAdmin
      .from('blogs')
      .update(updateData)
      .eq('id', id)
      .select('*')
      .single();

    if (error) throw error;

    res.json(successResponse('Blog updated successfully', {
      ...blog,
      tags: blog.tags || [],
      structured_content: blog.structured_content || [],
      content_images: blog.content_images || []
    }));
  } catch (error) {
    console.error('Error updating blog:', error);
    res.status(500).json(errorResponse('Failed to update blog'));
  }
};

// Delete blog post (superadmin only)
const deleteBlog = async (req, res) => {
  try {
    const { id } = req.params;

    // Check if blog exists
    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { data: existingBlog, error: fetchError } = await supabaseAdmin
      .from('blogs')
      .select('*')
      .eq('id', id)
      .single();

    if (fetchError) {
      if (fetchError.code === 'PGRST116') {
        return res.status(404).json(errorResponse('Blog post not found'));
      }
      throw fetchError;
    }

    // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
    const { error } = await supabaseAdmin
      .from('blogs')
      .delete()
      .eq('id', id);

    if (error) throw error;

    res.json(successResponse('Blog deleted successfully'));
  } catch (error) {
    console.error('Error deleting blog:', error);
    res.status(500).json(errorResponse('Failed to delete blog'));
  }
};


module.exports = {
  getAllBlogs,
  getBlogBySlug,
  getBlogById,
  createBlog,
  updateBlog,
  deleteBlog,
};