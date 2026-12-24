// controller/adminProductController.js
const db = require("../../connections/mongo");
const Product = require("../models/product");
const { loadPricingContext } = require("../services/pricing/loadPricingContext");
const { applyPricingToProducts } = require("../services/pricing/applyProductPricing");
const { buildPricingScopeFromPricingScope } = require("../services/pricing/buildPricingScope");
const { applyBrandFilterToQuery, isUnassignedBrandFilter } = require("../utils/productBrandFilters");
const { variantUsesImageGroup, optionKeysFromVariantNames } = require("../utils/variantImageGroups");
const {
    summarizeConditions,
    attachConditions,
    attachVariantFacets,
    allowedColoursFromAttribute,
    listingAttributesExpr,
    conditionAttributesExpr,
    conditionVariantsProjection,
    attachProjectedConditions,
    conditionMatchClauses,
} = require("../utils/productConditions");
const productCategory = require("../models/productCategories");

// Fields added to listing projections only to compute conditions
const CONDITION_STRIP = { omit: ['variantNames'], omitVariantFields: ['status', 'attributes'] };

// Colour filter only offers the admin "Color" attribute's colours (Variant
// Attributes > Color). Cached for a minute so listings stay one query.
let colourCache = { at: 0, map: null };
async function loadAllowedColours() {
    if (colourCache.map && Date.now() - colourCache.at < 60 * 1000) return colourCache.map;
    try {
        const VariantAttribute = require('../models/VariantAttribute');
        const attr = await VariantAttribute.findOne({ slug: 'color' }).select('values.name values.isActive').lean();
        colourCache = { at: Date.now(), map: allowedColoursFromAttribute(attr) };
    } catch (error) {
        console.error('Could not load the Color attribute for filters:', error.message);
        colourCache = { at: Date.now(), map: null }; // no list: show every colour
    }
    return colourCache.map;
}

const bcrypt = require("bcrypt");
const crypto = require('crypto');
const { features } = require("process");
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const moment = require('moment');
const mongoose = require('mongoose');

// Import services
const updateProductService = require('../services/productService/updateProduct');
const bulkSheetService = require('../services/productService/bulkSheet');
const createProductService = require('../services/productService/createProduct');
const importProductsService = require('../services/productService/importProducts');
const { shiftVideosAfterImageRemoval } = require('../utils/productVideos');

// Use memory storage for Vercel Blob uploads
const storage = multer.memoryStorage();

const uploadImage = multer({
    storage: storage,
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB limit
    }
}).any();

const adminProductController = {

    createProduct: async (req, res) => {
        try {
            uploadImage(req, res, async function (err) {
                if (err instanceof multer.MulterError) {
                    console.error('Multer error:', err);
                    return res.json({ message: 'Error uploading image', status: 400 });
                } else if (err) {
                    console.error('File upload error:', err);
                    return res.json({ message: 'Failed to upload image', status: 500 });
                }

                // Extract data from the request body
                const {
                    name, category, subcategory, tags, brand, condition, is_featured,
                    is_refundable, is_authenticated, low_stock_quantity_alert,
                    Shipping_Information, has_warranty, productType, discount,
                    Purchase_Quantity, status, Seo_Meta, Product_summary,
                    Product_description, specifications, comesWithItems, variantDesc,
                    sim_option, productSalePrice, battery, producturl
                } = req.body;

                // Call service to handle business logic
                const result = await createProductService.createProduct({
                    name, category, subcategory, tags, brand, condition, is_featured,
                    is_refundable, is_authenticated, low_stock_quantity_alert,
                    has_warranty, productType, status, Seo_Meta, Product_summary,
                    Product_description, specifications, comesWithItems, variantDesc,
                    sim_option, battery, producturl, req
                });

                // Handle service result
                if (!result.success) {
                    return res.json({ message: result.message, status: result.status });
                }

                return res.json({ message: result.message, product: result.product, status: result.status });
            });

        } catch (error) {
            console.error('Error creating product:', error);
            return res.json({ message: 'Failed to create product', status: 500 });
        }
    },

    /**
     * Every dropdown-backed value a product can reference, in one call.
     * Feeds the spreadsheet export's data-validation lists so the options in
     * the file always match what the product form itself offers.
     */
    getCsvReferenceData: async (req, res) => {
        try {
            const ProductCategory = require('../models/productCategories');
            const ProductTag = require('../models/productTags');
            const VariantAttribute = require('../models/VariantAttribute');

            const [categories, tags, attributes] = await Promise.all([
                ProductCategory.find({ isPublish: true }, { name: 1, subCategory: 1 }).lean(),
                ProductTag.find({ isPublished: true }, { name: 1 }).lean(),
                VariantAttribute.find({ isDeleted: { $ne: true }, isActive: { $ne: false } }).lean(),
            ]);

            const reference = {
                categories: categories.map(c => ({
                    name: c.name,
                    subCategories: Array.isArray(c.subCategory) ? c.subCategory : [],
                })),
                tags: tags.map(t => t.name).filter(Boolean),
                attributes: attributes.map(a => ({
                    name: a.name,
                    slug: a.slug,
                    hasModels: !!a.hasModels,
                    values: (a.values || [])
                        .filter(v => v.isActive !== false && v.isDeleted !== true)
                        .map(v => ({
                            name: v.name,
                            slug: v.slug,
                            models: (v.models || [])
                                .filter(m => m.isActive !== false && m.isDeleted !== true)
                                .map(m => ({ name: m.name, slug: m.slug })),
                        })),
                })),
            };

            return res.json({ message: 'Reference data retrieved', reference, status: 200 });
        } catch (error) {
            console.error('Error getting CSV reference data:', error);
            return res.json({ message: 'Failed to get reference data', status: 500 });
        }
    },

    /**
     * Bulk import products parsed from CSV by the admin panel.
     * Body: { products: [...], updateExisting?: boolean, dryRun?: boolean }
     */
    /**
     * "Prices & Content" sheet export: variant prices/identifiers and product
     * descriptions/perks. Body { ids, part } or query ?ids=<id,id,...>&part=;
     * no ids = every product; part "prices" or "content" returns only that half.
     */
    exportPricesContentSheet: async (req, res) => {
        try {
            // POST body { ids } for long lists (a whole brand); GET ?ids=a,b for a few.
            const ids = Array.isArray(req.body?.ids)
                ? req.body.ids.map((s) => String(s).trim()).filter(Boolean)
                : String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean);
            // part=prices | content exports one half only, so the file stays small.
            const part = String(req.body?.part || req.query.part || '').trim().toLowerCase();
            const data = await bulkSheetService.exportSheet({ ids, part });
            return res.json({ status: 200, ...data });
        } catch (error) {
            console.error('Error exporting prices/content sheet:', error);
            return res.status(500).json({ status: 500, message: error.message || 'Export failed' });
        }
    },

    /**
     * "Prices & Content" sheet import. Body: { variants: [...], content: [...], dryRun }.
     * Matches by product/variant id; blank cells keep stored values.
     */
    importPricesContentSheet: async (req, res) => {
        try {
            const { variants = [], content = [], dryRun = true, clearBlank = false } = req.body || {};
            if (!Array.isArray(variants) || !Array.isArray(content)) {
                return res.status(400).json({ status: 400, message: 'variants and content must be lists' });
            }
            const result = await bulkSheetService.importSheet({
                variants,
                content,
                dryRun: dryRun !== false,
                clearBlank: clearBlank === true,
            });
            return res.json({ status: 200, ...result });
        } catch (error) {
            console.error('Error importing prices/content sheet:', error);
            return res.status(500).json({ status: 500, message: error.message || 'Import failed' });
        }
    },

    importProducts: async (req, res) => {
        try {
            const { products, updateExisting = true, dryRun = false, clearBlankFields = [] } = req.body || {};

            if (!Array.isArray(products) || products.length === 0) {
                return res.json({ message: 'No products supplied', status: 400 });
            }

            const result = await importProductsService.importProducts(products, {
                updateExisting,
                dryRun,
                clearBlankFields,
            });

            return res.json({
                message: result.message,
                results: result.results,
                details: result.details,
                status: result.status,
            });
        } catch (error) {
            console.error('Error importing products:', error);
            return res.json({ message: error.message || 'Failed to import products', status: 500 });
        }
    },

    getAllActiveProduct: async (req, res) => {
        try {
            // Storefront listing/slider payload. Exclusion projection drops the
            // heavy fields that ONLY the product-detail page / navbar-search read
            // (verified: none are read off the products Redux slice). variantValues
            // variantValues and all pricing fields are kept for applyPricingToProducts.
            // Exclusion (not inclusion) keeps every other field, so no card can break
            // from a missed field. Filter is index-covered by { status: 1, createdAt: -1 }.
            const LISTING_EXCLUDED_FIELDS =
                '-Product_description -Product_description_blocks -Gallery_Images -Gallery_Videos ' +
                '-varImgGroup -Seo_Meta -product_Specifications -variantDescription ' +
                '-relatedProducts -topsection -topSectionItems -comesWithItems ' +
                '-battery -perks_and_benefits -Product_summary';
            // Deleted products keep status true, so they must be excluded too
            const products = await Product.find({ status: 'true', isdeleted: { $ne: true } })
                .select(LISTING_EXCLUDED_FIELDS)
                .lean();

            if (!products) {
                return res.json({ message: 'Products not found', status: 404 });
            }

            const scope = buildPricingScopeFromPricingScope(req.pricingScope);
            const ctx = await loadPricingContext(scope);
            const productsWithResolvedPrice = attachConditions(applyPricingToProducts(products, ctx));

            return res.json({ message: 'Products retrieved', products: productsWithResolvedPrice, status: 201 });
        } catch (error) {
            console.error('Error getting products:', error);
            return res.json({ message: 'Failed to get products', status: 500 });
        }

    },
    getAllDeactiveProduct: async (req, res) => {
        try {
            const products = await Product.find({ status: false, isdeleted: false });

            if (!products) {
                return res.json({ message: 'Products not found', status: 404 });
            }

            return res.json({ message: 'Products retrieved', products, status: 201 });  
        } catch (error) {
                console.error('Error getting products:', error);
                return res.json({ message: 'Failed to get products', status: 500 });    

            }
    },

    updateProduct: async (req, res) => {
        try {
            uploadImage(req, res, async function (err) {
                if (err instanceof multer.MulterError) {
                    console.error('Multer error:', err);
                    return res.json({ message: 'Error uploading image', status: 400 });
                } else if (err) {
                    console.error('Error uploading image:', err);
                    return res.json({ message: 'Failed to upload image', status: 500 });
                }

                // Extract data from request
                const {
                    name, category, subcategory, mainCategory, tags, brand, condition, is_featured,
                    is_refundable, is_authenticated, low_stock_quantity_alert,
                    Shipping_Information, has_warranty, productType, discount,
                    Purchase_Quantity, status, Seo_Meta, Product_summary,
                    Product_description, Product_description_blocks, descriptionBlockImageCount,
                    comesWithItems, topSectionItems, selectOption, specifications, variantDesc,
                    sim_option, battery, producturl, seeAccessoriesWeDontNeed, topsection,
                    perks_and_benefits
                } = req.body;

                const { id } = req.params;

                // Call service to handle business logic. The outer try/catch
                // does not cover this callback: without its own, a failed save
                // sent no response at all and the admin's Update button hung.
                let result;
                try {
                    result = await updateProductService.updateProduct(id, {
                        name, category, subcategory, mainCategory, tags, brand, condition, is_featured,
                        is_refundable, is_authenticated, low_stock_quantity_alert,
                        has_warranty, productType, status, Seo_Meta, Product_summary,
                        Product_description, Product_description_blocks, descriptionBlockImageCount,
                        comesWithItems, topSectionItems, selectOption, specifications, variantDesc,
                        sim_option, battery, producturl, seeAccessoriesWeDontNeed, topsection,
                        perks_and_benefits, req
                    });
                } catch (error) {
                    console.error('Error updating product:', error);
                    const reason = error?.code === 11000
                        ? 'another product already uses this product URL'
                        : error?.message || 'unexpected error';
                    return res.json({ message: `Failed to update product: ${reason}`, status: 500 });
                }

                // Handle service result
                if (!result.success) {
                    return res.json({ message: result.message, status: result.status });
                }

                return res.json({ message: result.message, product: result.product, status: result.status });
            });

        } catch (error) {
            console.error('Error updating product:', error);
            return res.json({ message: 'Failed to update product', status: 500 });
        }
    },

    deleteProduct: async (req, res) => {
        try {
            const { id } = req.params;
            const deletedProduct = await Product.findByIdAndUpdate(id, { isdeleted: true },{ status: false }, { new: true });
            if (!deletedProduct) {
                return res.json({ message: 'Product not found', status: 404 });
            }
            return res.json({ message: 'Product deleted successfully', deletedProduct, status: 201 });
        } catch (error) {
            console.error('Error deleting product:', error);
            return res.json({ message: 'Failed to delete product', status: 500 });
        }
    },

    deleteProductPermanent: async (req, res) => {
        try {
            const { id } = req.params;
            const deletedProduct = await Product.findByIdAndDelete(id);
            if (!deletedProduct) {
                return res.json({ message: 'Product not found', status: 404 });
            }
            return res.json({ message: 'Product deleted successfully', deletedProduct, status: 201 });
        } catch (error) {
            console.error('Error deleting product:', error);
            return res.json({ message: 'Failed to delete product', status: 500 });
        }
    },

    restoreDeleteProduct: async (req, res) => {
        try {
            const { id } = req.params;
            const current = await Product.findById(id).select('producturl').lean();
            if (!current) {
                return res.json({ message: 'Product not found', status: 404 });
            }
            // An import that re-created this product renamed the deleted copy to
            // "<url>-deleted-<id>". Take the original url back only if it is free.
            const update = { isdeleted: false };
            const suffix = `-deleted-${id}`;
            if (typeof current.producturl === 'string' && current.producturl.endsWith(suffix)) {
                const original = current.producturl.slice(0, -suffix.length);
                if (original && !(await Product.exists({ producturl: original }))) {
                    update.producturl = original;
                }
            }
            const restoredProduct = await Product.findByIdAndUpdate(id, update, { new: true });
            if (!restoredProduct) {
                return res.json({ message: 'Product not found', status: 404 });
            }
            return res.json({ message: 'Product restored successfully', restoredProduct, status: 201 });
        } catch (error) {
            console.error('Error restoring deleted product:', error);
            return res.json({ message: 'Failed to restore deleted product', status: 500 });
        }
    },
    getDeletedProduct: async (req, res) => {
        try {
            const deletedProducts = await Product.find({ isdeleted: true });
            if (!deletedProducts) {
                return res.json({ message: 'No deleted products found', status: 404 });
            }
            return res.json({ message: 'Deleted products retrieved successfully', deletedProducts, status: 201 });
        } catch (error) {
            console.error('Error getting deleted products:', error);
            return res.json({ message: 'Failed to get deleted products', status: 500 });
        }
    },

    // Delete specific image from product (thumbnail or gallery)
    deleteProductImage: async (req, res) => {
        try {
            const { id } = req.params;
            const { imageType, imageIndex, imagePath } = req.body;

            const product = await Product.findById(id);
            if (!product) {
                return res.json({ message: 'Product not found', status: 404 });
            }

            let updateQuery = {};

            if (imageType === 'thumbnail') {
                // Delete thumbnail image
                updateQuery = { thumbnail_image: null };
            } else if (imageType === 'gallery') {
                // Delete specific gallery image by index
                if (imageIndex !== undefined && imageIndex >= 0) {
                    const updatedGalleryImages = [...(product.Gallery_Images || [])];
                    updatedGalleryImages.splice(imageIndex, 1);
                    updateQuery = {
                        Gallery_Images: updatedGalleryImages,
                        Gallery_Videos: shiftVideosAfterImageRemoval(product.Gallery_Videos, imageIndex)
                    };
                } else if (imagePath) {
                    // Delete by path if index not provided
                    const updatedGalleryImages = (product.Gallery_Images || []).filter(
                        img => img.path !== imagePath && img.url !== imagePath
                    );
                    updateQuery = { Gallery_Images: updatedGalleryImages };
                } else {
                    return res.json({ message: 'Image index or path required for gallery deletion', status: 400 });
                }
            } else {
                return res.json({ message: 'Invalid image type. Use "thumbnail" or "gallery"', status: 400 });
            }

            const updatedProduct = await Product.findByIdAndUpdate(id, updateQuery, { new: true });

            return res.json({
                message: `${imageType} image deleted successfully`,
                product: updatedProduct,
                status: 200
            });
        } catch (error) {
            console.error('Error deleting product image:', error);
            return res.json({ message: 'Failed to delete product image', status: 500 });
        }
    },

    // Delete variant image from product
    deleteVariantImage: async (req, res) => {
        try {
            const { id } = req.params;
            const { optionSlug, imageIndex } = req.body;

            console.log('=== DELETE VARIANT IMAGE ===');
            console.log('Product ID:', id);
            console.log('Option Slug:', optionSlug);
            console.log('Image Index:', imageIndex);

            const product = await Product.findById(id).lean();
            if (!product) {
                return res.json({ message: 'Product not found', status: 404 });
            }

            const normalizeSlug = (slug) => {
                if (!slug) return '';
                return String(slug)
                    .toLowerCase()
                    .trim()
                    .replace(/^variant\s+/i, '')
                    .replace(/[^a-z0-9]+/g, '-')
                    .replace(/^-+|-+$/g, '')
                    .replace(/-+/g, '-');
            };

            const targetKey = normalizeSlug(optionSlug);

            // First, merge duplicate groups with same normalized name and remove duplicate images
            const mergedGroups = {};
            (product.varImgGroup || []).forEach(group => {
                const key = normalizeSlug(group.name);
                if (!key) return;

                if (!mergedGroups[key]) {
                    mergedGroups[key] = {
                        name: key,
                        varImg: [],
                        _id: group._id
                    };
                }
                (group.varImg || []).forEach(img => {
                    const exists = mergedGroups[key].varImg.some(
                        existing => existing.url === img.url || existing.path === img.path
                    );
                    if (!exists) {
                        mergedGroups[key].varImg.push(img);
                    }
                });
            });

            if (mergedGroups[targetKey]) {
                const varImg = mergedGroups[targetKey].varImg;
                if (imageIndex >= 0 && imageIndex < varImg.length) {
                    varImg.splice(imageIndex, 1);
                }
            }

            const updatedVarImgGroup = Object.values(mergedGroups);

            const updatedVariantValues = (product.variantValues || []).map(variant => {
                // Only variants that take this group's images: deleting a "gold" image must not
                // touch "rose-gold" variants (splitting the name on "-" used to match them too).
                const matchesOption = variantUsesImageGroup(
                    variant.name, targetKey, updatedVarImgGroup, optionKeysFromVariantNames(product.variantNames)
                );
                if (matchesOption) {
                    const updatedImages = [...(variant.variantImages || [])];
                    if (imageIndex >= 0 && imageIndex < updatedImages.length) {
                        updatedImages.splice(imageIndex, 1);
                    }
                    return {
                        ...variant,
                        variantImages: updatedImages
                    };
                }
                return variant;
            });

            console.log('Cleaned & Updated varImgGroup:', JSON.stringify(updatedVarImgGroup, null, 2));

            const updatedProduct = await Product.findByIdAndUpdate(
                id,
                {
                    $set: {
                        varImgGroup: updatedVarImgGroup,
                        variantValues: updatedVariantValues
                    }
                },
                { new: true }
            );

            return res.json({
                message: 'Variant image deleted successfully',
                product: updatedProduct,
                status: 200
            });
        } catch (error) {
            console.error('Error deleting variant image:', error);
            return res.json({ message: 'Failed to delete variant image', status: 500 });
        }
    },

    statusProduct: async (req, res) => {
        try {
            const { id } = req.params;
            const { status } = req.body;
            const updatedStatus = status === true || status === "true";

            const updatedProduct = await Product.findByIdAndUpdate(
                id,
                { status: updatedStatus, updatedAt: new Date() },
                { new: true }
            );
            if (!updatedProduct) {
                return res.json({ error: 'Product not found', status: 404 });
            }
            return res.json({ message: 'Product status updated successfully', updatedProduct, status: 201 });
        } catch (error) {
            console.error('Error updating product status:', error);
            return res.json({ error: 'Failed to update product status', status: 500 });
        }
    },

    featureProduct: async (req, res) => {
        try {
            const { id } = req.params;
            const { is_featured } = req.body;
            console.log(is_featured)
            const updatedProduct = await Product.findByIdAndUpdate(id, { is_featured: req.body.is_featured });
            console.log(updatedProduct)
            if (!updatedProduct) {
                return res.json({ error: 'Product not found', status: 404 });
            }
            return res.json({ message: 'Product featured updated successfully', updatedProduct, status: 201 });
        } catch (error) {
            console.error('Error updating product featured:', error);
            return res.json({ error: 'Failed to update product featured', status: 500 });
        }
    },

    dublicateProductImage: async (req, res) => {
        try {
            const { id } = req.params;

            // Step 1: Retrieve the product with the given ID
            const originalProduct = await Product.findById(id);
            if (!originalProduct) {
                return res.status(404).json({ message: 'Product not found', status: 404 });
            }

            // Step 2: Create a copy of the product with a new ID and modified name
            const productObject = originalProduct.toObject();

            // Generate a unique producturl by appending timestamp
            const timestamp = Date.now();
            const uniqueProductUrl = `${originalProduct.producturl}-copy-${timestamp}`;

            const copiedProduct = new Product({
                ...productObject,
                name: `${originalProduct.name} (Copy)`,
                producturl: uniqueProductUrl,
                _id: new mongoose.Types.ObjectId(),
                status: false // Set the status of the duplicated product to false
            });

            // Step 3: Modify the filenames for images before saving
            if (copiedProduct.thumbnail_image && copiedProduct.thumbnail_image.filename) {
                copiedProduct.thumbnail_image.filename += ' (copy)';
            }

            if (copiedProduct.Gallery_Images && Array.isArray(copiedProduct.Gallery_Images)) {
                copiedProduct.Gallery_Images.forEach(image => {
                    if (image && image.filename) {
                        image.filename += ' (copy)';
                    }
                });
            }

            // Step 4: Save the copied product
            const savedCopiedProduct = await copiedProduct.save();

            // Return the response with the duplicated product
            return res.status(201).json({ message: 'Product duplicated successfully', copiedProduct: savedCopiedProduct, status: 201 });
        } catch (error) {
            console.error('Error duplicating product:', error);
            return res.status(500).json({ message: 'Failed to duplicate product', error: error.message, status: 500 });
        }
    },
    getProductByName: async (req, res) => {
        try {
            const { productname } = req.params;
            console.log('=== GET PRODUCT BY ID ===');
            console.log('Product ID:', productname);

            // Try to find by ID first, then by name if that fails
            let product = null;

            // Check if it looks like a MongoDB ObjectId (24 hex chars)
            if (/^[0-9a-fA-F]{24}$/.test(productname)) {
                product = await Product.findById(productname);
                console.log("Searched by ID, found:", product ? 'Yes' : 'No');
            }

            // If not found by ID, try by name
            if (!product) {
                product = await Product.findOne({
                    name: { $regex: new RegExp(productname, 'i') }
                });
                console.log("Searched by name, found:", product ? 'Yes' : 'No');
            }

            if (!product) {
                return res.json({ message: 'Product not found', status: 404 });
            }

            return res.json({ message: 'Product retrieved', product, status: 201 });
        } catch (error) {
            console.error('Error getting product:', error.message);
            return res.json({ message: 'Failed to get product: ' + error.message, status: 500 });
        }
    },

    getProductBySlug: async (req, res) => {
        try {
            const { slug } = req.params;
            let product = await Product.findOne({ producturl: slug });

            if (!product) {
                const escaped = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                product = await Product.findOne({
                    producturl: { $regex: new RegExp(`^${escaped}(-\\d{13})?$`, 'i') }
                });
            }

            if (!product) {
                return res.json({ message: 'Product not found', status: 404 });
            }

            return res.json({ message: 'Product retrieved', product, status: 201 });
        } catch (error) {
            console.error('Error getting product by slug:', error);
            return res.json({ message: 'Failed to get product', status: 500 });
        }
    },

    getProductByproducturl: async (req, res) => {
        try {
            const { producturl } = req.body;
            
            console.log('[getProductByproducturl] Searching for:', producturl);

            // Try exact match first
            let product = await Product.findOne({ producturl });
            
            if (!product) {
                console.log('[getProductByproducturl] Exact match not found, trying case-insensitive...');
                product = await Product.findOne({ 
                    producturl: { $regex: new RegExp(`^${producturl}$`, 'i') }
                });
            }

            // Fallback: the incoming URL may have the timestamp stripped.
            // Match stored producturl that equals the slug + an optional 13-digit suffix.
            if (!product) {
                const escaped = producturl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                product = await Product.findOne({
                    producturl: { $regex: new RegExp(`^${escaped}(-\\d{13})?$`, 'i') }
                });
                if (product) {
                    console.log('[getProductByproducturl] Matched via timestamp-stripped fallback:', product.producturl);
                }
            }
            
            if (!product) {
                const similarProducts = await Product.find({ 
                    producturl: { $regex: new RegExp(producturl.split('-').slice(0, 3).join('-'), 'i') }
                }, { producturl: 1, name: 1 }).limit(5);
                
                console.log('[getProductByproducturl] Product not found. Similar products:', 
                    similarProducts.map(p => p.producturl));
                
                return res.json({ message: 'Product not found', status: 404 });
            }
            
            console.log('[getProductByproducturl] Found product:', product.name);

            // Fetch FAQs for this product from ProductFaq collection
            const ProductFaq = require('../models/productFaqs');
            const faqDetails = await ProductFaq.find({
                productId: product._id,
                status: 'Published'
            }).sort({ order: 1 });

            // Fetch Reviews for this product from ProductReview collection
            const ProductReview = require('../models/productReviews');
            const reviewDetails = await ProductReview.find({
                productId: product._id,
                status: 'Approved'
            }).sort({ createdAt: -1 });

            // Helper function to normalize slugs for comparison (handles both hyphen and underscore formats).
            // Spaces too: imported products can hold the option's name ("Charging Cable")
            // where its slug ("charging-cable") is expected.
            const normalizeSlug = (s) => s ? String(s).toLowerCase().trim().replace(/[\s_-]+/g, '-') : '';

            // Fetch topSectionItems with full data (icon, description) from VariantAttribute
            // Try both underscore and hyphen versions of slug for backwards compatibility
            const VariantAttribute = require('../models/VariantAttribute');
            let populatedTopSectionItems = [];
            if (product.topSectionItems && product.topSectionItems.length > 0) {
                const topSectionAttribute = await VariantAttribute.findOne({ 
                    $or: [{ slug: 'top_section' }, { slug: 'top-section' }]
                });
                if (topSectionAttribute && topSectionAttribute.values) {
                    populatedTopSectionItems = product.topSectionItems.map(slug => {
                        const normalizedProductSlug = normalizeSlug(slug);
                        const matchedValue = topSectionAttribute.values.find(v => normalizeSlug(v.slug) === normalizedProductSlug)
                            || topSectionAttribute.values.find(v => normalizeSlug(v.name) === normalizedProductSlug);
                        // Switched off or deleted in Product Options: hide it on the site
                        if (matchedValue && (matchedValue.isActive === false || matchedValue.isDeleted === true)) {
                            return null;
                        }
                        if (matchedValue) {
                            return {
                                slug: matchedValue.slug,
                                name: matchedValue.name,
                                icon: matchedValue.icon || null,
                                description: matchedValue.description || null,
                                image: matchedValue.image || null,
                                fromCatalog: true
                            };
                        }
                        // Fallback if slug not found in VariantAttribute
                        return {
                            slug: slug,
                            name: slug.split(/[-_]/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
                            icon: null,
                            description: null,
                            image: null,
                            fromCatalog: false
                        };
                    }).filter(Boolean);
                } else {
                    populatedTopSectionItems = product.topSectionItems.map(slug => ({
                        slug,
                        name: slug.split(/[-_]/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
                        icon: null,
                        description: null,
                        image: null,
                        fromCatalog: false
                    }));
                }
            }

            // Fetch comesWithItems with full data (icon, description) from VariantAttribute
            // Try both underscore and hyphen versions of slug for backwards compatibility
            let populatedComesWithItems = [];
            if (product.comesWithItems && product.comesWithItems.length > 0) {
                const comesWithAttribute = await VariantAttribute.findOne({ 
                    $or: [{ slug: 'comes_with' }, { slug: 'comes-with' }]
                });
                if (comesWithAttribute && comesWithAttribute.values) {
                    populatedComesWithItems = product.comesWithItems.map(slug => {
                        // Match using normalized slugs to handle underscore/hyphen inconsistencies
                        const normalizedProductSlug = normalizeSlug(slug);
                        const matchedValue = comesWithAttribute.values.find(v => normalizeSlug(v.slug) === normalizedProductSlug)
                            || comesWithAttribute.values.find(v => normalizeSlug(v.name) === normalizedProductSlug);
                        // Switched off or deleted in Product Options: hide it on the site
                        if (matchedValue && (matchedValue.isActive === false || matchedValue.isDeleted === true)) {
                            return null;
                        }
                        if (matchedValue) {
                            return {
                                slug: matchedValue.slug,
                                name: matchedValue.name,
                                icon: matchedValue.icon || null,
                                description: matchedValue.description || null,
                                image: matchedValue.image || null,
                                fromCatalog: true
                            };
                        }
                        // Fallback if slug not found in VariantAttribute
                        return {
                            slug: slug,
                            name: slug.split(/[-_]/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
                            icon: null,
                            description: null,
                            image: null,
                            fromCatalog: false
                        };
                    }).filter(Boolean);
                } else {
                    populatedComesWithItems = product.comesWithItems.map(slug => ({
                        slug,
                        name: slug.split(/[-_]/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
                        icon: null,
                        description: null,
                        image: null,
                        fromCatalog: false
                    }));
                }
            }

            // SIM option picked in the product form ("Select Options"), shown under the
            // product name on the website. The product stores the option's slug; the
            // display name lives on the 'select_options' attribute. Switched-off or
            // deleted options are hidden. Older products may hold free text in sim_options.
            let selectOptionName = null;
            const selectedSlug = normalizeSlug(product.selectOption);
            if (selectedSlug) {
                const selectAttribute = await VariantAttribute.findOne({
                    $or: [{ slug: 'select_options' }, { slug: 'select-options' }]
                });
                const values = (selectAttribute && selectAttribute.values) || [];
                const matched = values.find(v => normalizeSlug(v.slug) === selectedSlug)
                    || values.find(v => normalizeSlug(v.name) === selectedSlug);
                if (matched) {
                    if (matched.isActive !== false && matched.isDeleted !== true) selectOptionName = matched.name;
                } else {
                    selectOptionName = selectedSlug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
                }
            } else {
                const legacy = String(product.sim_options ?? '').trim();
                if (legacy && !['null', 'undefined'].includes(legacy.toLowerCase())) selectOptionName = legacy;
            }

            // Add faqDetails and reviewDetails to product response
            const productWithDetails = product.toObject();
            productWithDetails.selectOptionName = selectOptionName;
            productWithDetails.faqDetails = faqDetails;
            productWithDetails.reviewDetails = reviewDetails;
            productWithDetails.topSectionItemsPopulated = populatedTopSectionItems;
            productWithDetails.comesWithItemsPopulated = populatedComesWithItems;

            // Log Comes With items
            if (populatedComesWithItems.length > 0) {
                console.log('\n=== Comes With Items ===');
                populatedComesWithItems.forEach(item => {
                    console.log(`- ${item.name}: ${item.description || 'No description'}`);
                });
                console.log('========================\n');
            }

            return res.json({ message: 'Product retrieved', product: productWithDetails, status: 201 });
        } catch (error) {
            console.error('Error getting product:', error);
            return res.json({ message: 'Failed to get product', status: 500 });
        }

    },

    getProductmetadataByproducturl: async (req, res) => {
        try {
            const { producturl } = req.params;
    
            let product = await Product.findOne({ producturl });
            if (!product) {
                const escaped = producturl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                product = await Product.findOne({
                    producturl: { $regex: new RegExp(`^${escaped}(-\\d{13})?$`, 'i') }
                });
            }
            if (!product) {
                return res.json({ message: 'Product not found', status: 404 });
            }
    
            // Extract necessary fields from the product
            const productMetaData = product.Seo_Meta || {};
            const { name, productType, rating, meta_Image, variantValues } = product;
    
            // Map over variantValues to get metadata
            const variantMetaDatas = variantValues.map(variant => ({
                metaImage: variant.metaImage,
                name: variant.name,
                metaTitle: variant.metaTitle,
                metaKeywords: variant.metaKeywords,
                metaDescription: variant.metaDescription,
                metaSchemas: variant.metaSchemas,
                _id: variant._id
            }));
    
            // Construct the response
            const response = {
                message: 'Product metadata retrieved',
                productMetaData: {
                    metaTitle: productMetaData.metaTitle || null,
                    metaDescription: productMetaData.metaDescription || null,
                    metaKeywords: productMetaData.metaKeywords || null,
                    metaSchemas: productMetaData.metaSchemas || []
                },
                name,
                productType,
                producturl,
                rating,
                meta_Image,
                variantMetaDatas,
                status: 201
            };
    
            return res.json(response);
        } catch (error) {
            console.error('Error getting product metadata:', error);
            return res.json({ message: 'Failed to get product metadata', status: 500 });
        }
    },
    
    getProductsHomepage: async (req, res) => {
        try {
            const rawProducts = await Product.aggregate([
                { $match: { status: true } },
                {
                    $project: {
                        name: 1,
                        thumbnail_image: 1,
                        is_featured: 1,
                        _id: 1,
                        minPrice: { $min: "$variantValues.Price" },
                        minSalePrice: { $min: "$variantValues.salePrice" },
                        averageRating: { $avg: "$reviewDetails.rating" },
                        condition: 1,
                        // Only used to compute conditions; stripped before responding
                        variantNames: 1,
                        conditionVariants: conditionVariantsProjection,
                        category: 1,
                        subCategory: 1,
                        producturl: 1,
                        createdAt: 1,
                        updatedAt: 1,
                    },
                },
            ]);
            const products = attachProjectedConditions(rawProducts);
    
            if (!products || products.length === 0) {
                return res.status(404).json({ message: 'Products not found' });
            }
    
            return res.status(201).json({ message: 'Products retrieved', products ,status : 201});
        } catch (error) {
            console.error('Error getting products:', error);
            return res.status(500).json({ message: 'Failed to get products' });
        }
    },

   
    getLatestProductsHomepage: async (req, res) => {
        try {
            const rawProducts = await Product.aggregate([
                { $match: { status: true } },
                // Add computed field for total stock across all variants
                {
                    $addFields: {
                        totalStock: {
                            $sum: {
                                $map: {
                                    input: { $ifNull: ["$variantValues", []] },
                                    as: "variant",
                                    in: { $ifNull: ["$$variant.Quantity", 0] }
                                }
                            }
                        }
                    }
                },
                // Filter out products with no stock (totalStock must be > 0)
                { $match: { totalStock: { $gt: 0 } } },
                { $sort: { createdAt: -1 } }, // Sort by createdAt in descending order
                { $limit: 10 }, // Limit the results to 10
                {
                    $project: {
                        name: 1,
                        thumbnail_image: 1,
                        is_featured: 1,
                        _id: 1,
                        minPrice: { $min: "$variantValues.Price" },
                        minSalePrice: { $min: "$variantValues.salePrice" },
                        averageRating: { $avg: "$reviewDetails.rating" },
                        condition: 1,
                        // Only used to compute conditions; stripped before responding
                        variantNames: 1,
                        conditionVariants: conditionVariantsProjection,
                        category: 1,
                        subCategory: 1,
                        producturl: 1,
                        createdAt: 1,
                        updatedAt: 1,
                        totalStock: 1, // Include total stock in response
                    },
                },
            ]);
            const products = attachProjectedConditions(rawProducts);

            if (!products || products.length === 0) {
                return res.status(404).json({ message: 'Products not found' });
            }

            return res.status(201).json({ message: 'Products retrieved', products, status: 201 });
        } catch (error) {
            console.error('Error getting products:', error);
            return res.status(500).json({ message: 'Failed to get products' });
        }
    },
    
    getFeatureProductsHomepage: async (req, res) => {
        try {
            const rawProducts = await Product.aggregate([
                { $match: { status: true, is_featured: true } }, // Match products where status and is_featured are true
                { $sort: { createdAt: -1 } }, // Sort by createdAt in descending order
                { $limit: 10 }, // Limit the results to 10 products
                {
                    $project: {
                        name: 1,
                        thumbnail_image: 1,
                        is_featured: 1,
                        _id: 1,
                        minPrice: { $min: "$variantValues.Price" },
                        minSalePrice: { $min: "$variantValues.salePrice" },
                        averageRating: { $avg: "$reviewDetails.rating" },
                        condition: 1,
                        // Only used to compute conditions; stripped before responding
                        variantNames: 1,
                        conditionVariants: conditionVariantsProjection,
                        category: 1,
                        subCategory: 1,
                        producturl: 1,
                        createdAt: 1,
                        updatedAt: 1,
                    },
                },
            ]);
            const products = attachProjectedConditions(rawProducts);
    
            return res.status(200).json({
                message: products.length ? 'Products retrieved' : 'No featured products',
                products: products || [],
                status: 200
            });
        } catch (error) {
            console.error('Error getting products:', error);
            return res.status(500).json({ message: 'Failed to get products' });
        }
    },


    getRefurbishedProductsHomepage: async (req, res) => {
        try {
            const rawProducts = await Product.aggregate([
                {
                    $match: {
                        // Product-level condition, or sold in that condition via variants
                        $or: conditionMatchClauses(/^(Refurbished|Brand New)$/i),
                        $expr: {
                            $regexMatch: {
                                input: { $toString: "$subCategory" },
                                regex: "iPhone",
                                options: "i"
                            }
                        }
                    }
                },
                { $sort: { createdAt: -1 } },
                { $limit: 10 },
                {
                    $project: {
                        name: 1,
                        thumbnail_image: 1,
                        is_featured: 1,
                        _id: 1,
                        minPrice: { $min: "$variantValues.Price" },
                        minSalePrice: { $min: "$variantValues.salePrice" },
                        averageRating: { $avg: "$reviewDetails.rating" },
                        condition: 1,
                        // Only used to compute conditions; stripped before responding
                        variantNames: 1,
                        conditionVariants: conditionVariantsProjection,
                        category: 1,
                        subCategory: 1,
                        producturl: 1,
                        createdAt: 1,
                        updatedAt: 1,
                    }
                }
            ]);
            const products = attachProjectedConditions(rawProducts);

            if (!products || products.length === 0) {
                return res.status(404).json({ message: 'Products not found' });
            }

            return res.status(201).json({ message: 'Products retrieved', products, status: 201 });

        } catch (error) {
            console.error('Error getting products:', error);
            return res.status(500).json({ message: 'Failed to get products' });
        }
    },

    getTabletsAndIpadsHomepage: async (req, res) => {
        try {
            const rawProducts = await Product.aggregate([
                {
                    $match: {
                        status: true,
                        isdeleted: { $ne: true },
                        $or: [
                            {
                                // Apple iPads: category includes "Apple" AND subCategory includes "iPad"
                                $and: [
                                    { category: { $regex: /\bApple\b/i } },
                                    {
                                        $expr: {
                                            $regexMatch: {
                                                input: { $toString: "$subCategory" },
                                                regex: "iPad",
                                                options: "i"
                                            }
                                        }
                                    }
                                ]
                            },
                            {
                                // General Tablets: category includes "iPads-and-Tablets"
                                category: { $regex: /\biPads-and-Tablets\b/i }
                            }
                        ]
                    }
                },
                { $sort: { createdAt: -1 } },
                { $limit: 10 },
                {
                    $project: {
                        name: 1,
                        thumbnail_image: 1,
                        is_featured: 1,
                        _id: 1,
                        minPrice: { $min: "$variantValues.Price" },
                        minSalePrice: { $min: "$variantValues.salePrice" },
                        averageRating: { $avg: "$reviewDetails.rating" },
                        condition: 1,
                        // Only used to compute conditions; stripped before responding
                        variantNames: 1,
                        conditionVariants: conditionVariantsProjection,
                        category: 1,
                        subCategory: 1,
                        producturl: 1,
                        createdAt: 1,
                        updatedAt: 1,
                    }
                }
            ]);
            const products = attachProjectedConditions(rawProducts);

            if (!products || products.length === 0) {
                return res.status(404).json({ message: 'Tablets & iPads not found' });
            }

            return res.status(201).json({
                message: 'Tablets & iPads retrieved successfully',
                products,
                status: 201,
                totalCount: products.length
            });

        } catch (error) {
            console.error('Error getting tablets & iPads:', error);
            return res.status(500).json({ message: 'Failed to get tablets & iPads' });
        }
    },

    getLaptopsAndMacbooksHomepage: async (req, res) => {
        try {
            const rawProducts = await Product.aggregate([
                {
                    $match: {
                        status: true,
                        isdeleted: { $ne: true },
                        is_featured: true, // Only featured products
                        category: { $regex: /\bLaptops\b/i }
                    }
                },
                { $sort: { createdAt: -1 } },
                { $limit: 10 },
                {
                    $project: {
                        name: 1,
                        thumbnail_image: 1,
                        is_featured: 1,
                        _id: 1,
                        minPrice: { $min: "$variantValues.Price" },
                        minSalePrice: { $min: "$variantValues.salePrice" },
                        averageRating: { $avg: "$reviewDetails.rating" },
                        condition: 1,
                        // Only used to compute conditions; stripped before responding
                        variantNames: 1,
                        conditionVariants: conditionVariantsProjection,
                        category: 1,
                        subCategory: 1,
                        producturl: 1,
                        createdAt: 1,
                        updatedAt: 1,
                    }
                }
            ]);
            const products = attachProjectedConditions(rawProducts);

            if (!products || products.length === 0) {
                return res.status(404).json({ message: 'Laptops & Macbooks not found' });
            }

            return res.status(201).json({
                message: 'Laptops & Macbooks retrieved successfully',
                products,
                status: 201,
                totalCount: products.length
            });

        } catch (error) {
            console.error('Error getting laptops & macbooks:', error);
            return res.status(500).json({ message: 'Failed to get laptops & macbooks' });
        }
    },

    getProductsByCategoryname: async (req, res) => {
        try {
            const { categoryname } = req.params;
            console.log('Category query:', categoryname);

            const safeName = String(categoryname || '')
                .trim()
                .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

            // Match:
            // - category field (e.g. "Smartphones,Apple" or "Samsung")
            // - condition (e.g. /categories/refurbished/ → "Refurbished")
            // - brand (imported phones sit in Mobile-Phones but brand is Samsung)
            const products = await Product.aggregate([
                {
                    $match: {
                        status: true,
                        isdeleted: { $ne: true },
                        $or: [
                            { category: { $regex: new RegExp(safeName, 'i') } },
                            // Product-level condition or any variant condition ("brand-new" also matches "Brand New")
                            ...conditionMatchClauses(new RegExp(`^${safeName.replace(/-/g, '[-\\s]')}$`, 'i')),
                            { brand: { $regex: new RegExp(`^${safeName}$`, 'i') } },
                        ],
                    },
                },
                {
                    $project: {
                        name: 1,
                        thumbnail_image: 1,
                        is_featured: 1,
                        _id: 1,
                        variantValues: {
                            $map: {
                                input: "$variantValues",
                                as: "variant",
                                in: {
                                    name: "$$variant.name",
                                    Price: "$$variant.Price",
                                    salePrice: "$$variant.salePrice",
                                    Quantity: "$$variant.Quantity",
                                    SKU: "$$variant.SKU",
                                    // For conditions only; stripped before responding
                                    status: "$$variant.status",
                                    attributes: listingAttributesExpr("$$variant.attributes")
                                }
                            }
                        },
                        variantNames: 1,
                        minPrice: { $min: "$variantValues.Price" },
                        minSalePrice: { $min: "$variantValues.salePrice" },
                        averageRating: {
                            $cond: {
                                if: { $gt: [{ $size: { $ifNull: ["$reviewDetails", []] } }, 0] },
                                then: { $avg: { $ifNull: ["$reviewDetails.rating", []] } },
                                else: null,
                            },
                        },
                        condition: 1,
                        subCategory: 1,
                        category: 1,
                        producturl: 1,
                        createdAt: 1,
                        updatedAt: 1,
                        totalVariants: { $size: { $ifNull: ["$variantValues", []] } },
                        availableVariants: {
                            $size: {
                                $filter: {
                                    input: { $ifNull: ["$variantValues", []] },
                                    as: "variant",
                                    cond: { $gt: [{ $ifNull: ["$$variant.Quantity", 0] }, 0] }
                                }
                            }
                        },
                        availabilityPercentage: {
                            $cond: {
                                if: { $gt: [{ $size: { $ifNull: ["$variantValues", []] } }, 0] },
                                then: {
                                    $multiply: [
                                        {
                                            $divide: [
                                                {
                                                    $size: {
                                                        $filter: {
                                                            input: { $ifNull: ["$variantValues", []] },
                                                            as: "variant",
                                                            cond: { $gt: [{ $ifNull: ["$$variant.Quantity", 0] }, 0] }
                                                        }
                                                    }
                                                },
                                                { $size: { $ifNull: ["$variantValues", []] } }
                                            ]
                                        },
                                        100
                                    ]
                                },
                                else: 0
                            }
                        }
                    },
                },
                {
                    $sort: { availabilityPercentage: -1, createdAt: -1 }
                },
            ]);

            console.log('Products found by category:', products.length);

            if (!products || products.length === 0) {
                return res.status(201).json({
                    message: 'No products found for this category',
                    products: [],
                    status: 201,
                });
            }

            const scope = buildPricingScopeFromPricingScope(req.pricingScope);
            const ctx = await loadPricingContext(scope);
            const productsWithPrices = attachConditions(attachVariantFacets(applyPricingToProducts(products, ctx), { allowedColours: await loadAllowedColours() }), CONDITION_STRIP);

            return res.status(201).json({
                message: 'Products retrieved successfully',
                products: productsWithPrices,
                status: 201,
            });
        } catch (error) {
            console.error('Error getting products by category:', error);
            return res.status(500).json({ message: 'Failed to get products', status: 500 });
        }
    },
    

    getProductsBySubCategoryname: async (req, res) => {
        try {
            const { subcategoryname } = req.params;
            // Optional parent category slug (e.g. ?category=samsung). subCategory is
            // stored as a JSON string like {"Samsung":["sam-tablets"]}, so without
            // the parent, "tablets" also matches {"Lenovo":["lenovo-tablets"]}.
            const parentCategory = String(req.query.category || '').trim();
            console.log('SubCategory Name:', subcategoryname, '| parent:', parentCategory || '-');

            const escapeRegex = (s) => String(s || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            // Slugs use hyphens where stored names may use spaces ("mobile-phones" ↔ "Mobile Phones")
            const slugPattern = (s) => escapeRegex(s).replace(/-/g, '[-\\s]');
            const subPattern = slugPattern(subcategoryname);
            const subCategoryRegex = parentCategory
                // Sub must sit inside the parent's own array: "Samsung":[ ... "sam-tablets" ... ]
                ? new RegExp(`"${slugPattern(parentCategory)}"\\s*:\\s*\\[[^\\]]*${subPattern}`, 'i')
                : new RegExp(subPattern, 'i');

            // Use aggregation for optimized querying and processing
            const products = await Product.aggregate([
                {
                    $match: {
                        subCategory: { $regex: subCategoryRegex },
                        status: true,
                        isdeleted: { $ne: true },
                    },
                },
                {
                    $project: {
                        name: 1,
                        thumbnail_image: 1,
                        is_featured: 1,
                        _id: 1,
                        variantValues: {
                            $map: {
                                input: "$variantValues",
                                as: "variant",
                                in: {
                                    name: "$$variant.name",
                                    Price: "$$variant.Price",
                                    salePrice: "$$variant.salePrice",
                                    Quantity: "$$variant.Quantity",
                                    SKU: "$$variant.SKU",
                                    // For conditions only; stripped before responding
                                    status: "$$variant.status",
                                    attributes: listingAttributesExpr("$$variant.attributes")
                                }
                            }
                        },
                        variantNames: 1,
                        minPrice: { $min: "$variantValues.Price" },
                        minSalePrice: { $min: "$variantValues.salePrice" },
                        averageRating: {
                            $cond: {
                                if: { $gt: [{ $size: { $ifNull: ["$reviewDetails", []] } }, 0] },
                                then: { $avg: { $ifNull: ["$reviewDetails.rating", []] } },
                                else: null,
                            },
                        },
                        condition: 1,
                        subCategory: 1,
                        category: 1,
                        producturl: 1,
                        createdAt: 1,
                        updatedAt: 1,
                        totalVariants: { $size: { $ifNull: ["$variantValues", []] } },
                        availableVariants: {
                            $size: {
                                $filter: {
                                    input: { $ifNull: ["$variantValues", []] },
                                    as: "variant",
                                    cond: { $gt: [{ $ifNull: ["$$variant.Quantity", 0] }, 0] }
                                }
                            }
                        },
                        availabilityPercentage: {
                            $cond: {
                                if: { $gt: [{ $size: { $ifNull: ["$variantValues", []] } }, 0] },
                                then: {
                                    $multiply: [
                                        {
                                            $divide: [
                                                {
                                                    $size: {
                                                        $filter: {
                                                            input: { $ifNull: ["$variantValues", []] },
                                                            as: "variant",
                                                            cond: { $gt: [{ $ifNull: ["$$variant.Quantity", 0] }, 0] }
                                                        }
                                                    }
                                                },
                                                { $size: { $ifNull: ["$variantValues", []] } }
                                            ]
                                        },
                                        100
                                    ]
                                },
                                else: 0
                            }
                        }
                    },
                },
                {
                    $sort: { availabilityPercentage: -1, createdAt: -1 }
                },
            ]);

            console.log('Products found by subcategory name:', products);

            // If no products are found
            if (!products || products.length === 0) {
                return res.status(201).json({
                    message: 'No products found for this category',
                    products,
                    status: 201,
                });
            }

            const scope = buildPricingScopeFromPricingScope(req.pricingScope);
            const ctx = await loadPricingContext(scope);
            const productsWithPrices = attachConditions(attachVariantFacets(applyPricingToProducts(products, ctx), { allowedColours: await loadAllowedColours() }), CONDITION_STRIP);

            return res.status(201).json({
                message: 'Products retrieved successfully',
                products: productsWithPrices,
                status: 201,
            });
        } catch (error) {
            console.error('Error fetching category details:', error);
            return res.status(500).json({
                message: 'Failed to fetch category details',
                status: 500,
            });
        }
    },
    

    getProductsBySearch: async (req, res) => {
        try {
            const { searchname } = req.params;

            // The storefront sends the term hyphenated ("galaxy-a17"). Split it into words so
            // "Galaxy A17" matches by name, escape regex characters ("iPhone 15+" used to
            // throw), and require every word to appear in one of the searchable fields.
            const words = String(searchname || '')
                .replace(/[-_\s]+/g, ' ')
                .trim()
                .split(' ')
                .filter(Boolean)
                .slice(0, 8);

            if (words.length === 0) {
                return res.status(400).json({
                    message: 'Search query is required',
                    products: [],
                    status: 400,
                });
            }

            const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const wordClauses = words.map((word) => {
                const re = new RegExp(escapeRe(word), 'i');
                return {
                    $or: [
                        { name: { $regex: re } },
                        { producturl: { $regex: re } },
                        { category: { $regex: re } },
                        { subCategory: { $regex: re } },
                        { brand: { $regex: re } },
                    ],
                };
            });

            // Use aggregation for optimized querying and processing
            const products = await Product.aggregate([
                {
                    $match: {
                        status: true,
                        isdeleted: { $ne: true },
                        $and: wordClauses,
                    },
                },
                {
                    $project: {
                        name: 1,
                        thumbnail_image: 1,
                        is_featured: 1,
                        _id: 1,
                        variantValues: {
                            $map: {
                                input: "$variantValues",
                                as: "variant",
                                in: {
                                    name: "$$variant.name",
                                    Price: "$$variant.Price",
                                    salePrice: "$$variant.salePrice",
                                    Quantity: "$$variant.Quantity",
                                    SKU: "$$variant.SKU",
                                    // For conditions only; stripped before responding
                                    status: "$$variant.status",
                                    attributes: conditionAttributesExpr("$$variant.attributes")
                                }
                            }
                        },
                        variantNames: 1,
                        minPrice: { $min: "$variantValues.Price" },
                        minSalePrice: { $min: "$variantValues.salePrice" },
                        averageRating: {
                            $cond: {
                                if: { $gt: [{ $size: { $ifNull: ["$reviewDetails", []] } }, 0] },
                                then: { $avg: { $ifNull: ["$reviewDetails.rating", []] } },
                                else: null,
                            },
                        },
                        condition: 1,
                        subCategory: 1,
                        category: 1,
                        producturl: 1,
                        createdAt: 1,
                        updatedAt: 1,
                        totalVariants: { $size: { $ifNull: ["$variantValues", []] } },
                        availableVariants: {
                            $size: {
                                $filter: {
                                    input: { $ifNull: ["$variantValues", []] },
                                    as: "variant",
                                    cond: { $gt: [{ $ifNull: ["$$variant.Quantity", 0] }, 0] }
                                }
                            }
                        },
                        isAccessory: {
                            $cond: {
                                if: { $regexMatch: { input: "$category", regex: /accessories/i } },
                                then: 1,
                                else: 0
                            }
                        },
                        availabilityPercentage: {
                            $cond: {
                                if: { $gt: [{ $size: { $ifNull: ["$variantValues", []] } }, 0] },
                                then: {
                                    $multiply: [
                                        {
                                            $divide: [
                                                {
                                                    $size: {
                                                        $filter: {
                                                            input: { $ifNull: ["$variantValues", []] },
                                                            as: "variant",
                                                            cond: { $gt: [{ $ifNull: ["$$variant.Quantity", 0] }, 0] }
                                                        }
                                                    }
                                                },
                                                { $size: { $ifNull: ["$variantValues", []] } }
                                            ]
                                        },
                                        100
                                    ]
                                },
                                else: 0
                            }
                        }
                    },
                },
                {
                    $sort: { isAccessory: 1, availabilityPercentage: -1, createdAt: -1 }
                },
            ]);

            if (!products || products.length === 0) {
                return res.status(201).json({
                    message: 'No products found for this search query',
                    products: [],
                    status: 201,
                });
            }

            // Variant prices are stored as strings, so Mongo's $min compares them as text
            // ("1099" < "999"). Recompute numerically so the price filter / sort are right.
            const numericMin = (values) => {
                const nums = (values || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
                return nums.length ? Math.min(...nums) : null;
            };
            const normalised = products.map((p) => {
                const variants = Array.isArray(p.variantValues) ? p.variantValues : [];
                return {
                    ...p,
                    minPrice: numericMin(variants.map((v) => v.Price)) ?? p.minPrice,
                    minSalePrice: numericMin(variants.map((v) => v.salePrice)) ?? p.minSalePrice,
                };
            });

            // Same customer / pricing-group prices as category pages.
            const scope = buildPricingScopeFromPricingScope(req.pricingScope);
            const ctx = await loadPricingContext(scope);
            const productsWithPrices = attachConditions(applyPricingToProducts(normalised, ctx), CONDITION_STRIP);

            return res.status(201).json({
                message: 'Products retrieved successfully',
                products: productsWithPrices,
                status: 201,
            });
        } catch (error) {
            console.error('Error fetching products by search:', error);
            return res.status(500).json({
                message: 'Failed to fetch products',
                status: 500,
            });
        }
    },
    
    

    updateStatusProduct: async (req, res) => {
        try {
            const { id } = req.params;
            const { status } = req.body;
    
            // Update the status to true or false based on the incoming status value
            const updatedStatus = status === true ? true : false;
    
            // Find the product and update its status
            const product = await Product.findByIdAndUpdate(id, { status: updatedStatus }, { new: true });
    
            // If the product is not found
            if (!product) {
                return res.json({ message: 'Product not found', status: 404 });
            }
    
            // Return success message with the updated product
            return res.json({ message: 'Product status updated successfully', product, status: 200 });
        } catch (error) {
            console.error('Error updating product status:', error);
            return res.json({ error: 'Failed to update product status', status: 500 });
        }
    },

    getAllActiveProductForSidebar: async (req, res) => {
        try {
            const products = await Product.find({ status: true });
            return res.json({ message: 'Products retrieved', products, status: 201 });
        } catch (error) {
            console.error('Error fetching products:', error);
            return res.json({ error: 'Failed to fetch products', status: 500 });
        }
    },
    getAllActiveProductForAdminPanel: async (req, res) => {
        try {
            // const products = await Product.find();
            const products = await Product.find({ status: 'true' });
            if (!products) {
                return res.json({ message: 'Products not found', status: 404 });
            }

            return res.json({ message: 'Products retrieved', products, status: 201 });
        } catch (error) {
            console.error('Error getting products:', error);
            return res.json({ message: 'Failed to get products', status: 500 });
        }

    },

    getProductsAdminpage: async (req, res) => {
        try {
            // Validate and parse query parameters
            const batchSize = Math.max(parseInt(req.query.batchSize), 1) || 20; // Default batch size of 20
            const skipCount = Math.max(parseInt(req.query.skip), 0) || 0;       // Default skip count of 0
            const brandFilter = req.query.brand; // Get brand filter from query parameters
        
            // Build filter query
            let filterQuery = { status: true };
            
            // Add brand filter if provided
            if (brandFilter) {
                filterQuery.brand = brandFilter;
            }
        
            // Fetch products and count in parallel for better performance
            const [products, totalProductsCount] = await Promise.all([
              Product.find(filterQuery)
                .select('-Seo_Meta -comes_With -Product_description -meta_Image -reviewDetails -rating -product_Specifications -variantDescription -is_refundable -has_warranty -battery -tags -seeAccessoriesWeDontNeed -is_authenticated -low_stock_quantity_alert -sim_options -variantNames -varImgGroup')
                .sort({ createdAt: -1 })
                .skip(skipCount)
                .limit(batchSize)
                .lean(),
              Product.countDocuments(filterQuery)
            ]);
        
            // Send response with status code 200
            res.status(201).json({
              message: `Batch of products retrieved${brandFilter ? ` for brand: ${brandFilter}` : ''}`,
              products,
              totalProductsCount,
              status: 201,
            });
          } catch (error) {
            console.error('Error getting products:', error.message);
            res.status(500).json({ message: 'Failed to get products', status: 500 });
          }
    },
    


    
    getProductsAdminpagev2: async (req, res) => {
        try {
            const { searchname } = req.query;
            console.log('Search query:', searchname);

            // Build filter query
            let filterQuery = { status: true };

            // Add search filter if searchname is provided
            if (searchname && searchname.trim() !== '') {
                filterQuery.$or = [
                    { name: { $regex: new RegExp(searchname, 'i') } },
                    { producturl: { $regex: new RegExp(searchname, 'i') } },
                    { category: { $regex: new RegExp(searchname, 'i') } },
                    { subCategory: { $regex: new RegExp(searchname, 'i') } }
                ];
            }

            // Fetch products and count in parallel for better performance
            const [productsData, totalProductsCount] = await Promise.all([
              Product.find(filterQuery)
                .select('-Seo_Meta -comes_With -Product_description -meta_Image -reviewDetails -rating -product_Specifications -variantDescription -is_refundable -has_warranty -battery -tags -seeAccessoriesWeDontNeed -is_authenticated -low_stock_quantity_alert -sim_options -variantNames -varImgGroup -Product_summary')
                .sort({ createdAt: -1 })
                .lean(),
              Product.countDocuments(filterQuery)
            ]);

            // Modify Gallery_Images and variantValues for each product
            const products = productsData.map(product => {
              // Only include the first gallery image
              if (product.Gallery_Images && product.Gallery_Images.length > 0) {
                product.Gallery_Images = [product.Gallery_Images[0]];
              }

              // Keep slim variant rows for admin lists (pricing groups, etc.): price + stock + SKU
              if (product.productType) {
                if (product.productType.type === 'single') {
                  if (product.variantValues && product.variantValues.length > 0) {
                    product.variantValues = product.variantValues.map((variant) => ({
                      variantId: variant.variantId,
                      slug: variant.slug,
                      name: variant.name,
                      Price: variant.Price,
                      salePrice: variant.salePrice,
                      Quantity: variant.Quantity,
                      SKU: variant.SKU,
                    }));
                  } else {
                    delete product.variantValues;
                  }
                } else if (product.productType.type === 'variant') {
                  if (product.variantValues && product.variantValues.length > 0) {
                    product.variantValues = product.variantValues.map((variant) => ({
                      variantId: variant.variantId,
                      slug: variant.slug,
                      name: variant.name,
                      Price: variant.Price,
                      salePrice: variant.salePrice,
                      Quantity: variant.Quantity,
                      SKU: variant.SKU,
                    }));
                  } else {
                    delete product.variantValues;
                  }
                }
              } else if (product.variantValues && product.variantValues.length > 0) {
                // Missing productType (legacy): still expose slim variants for admin pricing UI.
                product.variantValues = product.variantValues.map((variant) => ({
                  variantId: variant.variantId,
                  slug: variant.slug,
                  name: variant.name,
                  Price: variant.Price,
                  salePrice: variant.salePrice,
                  Quantity: variant.Quantity,
                  SKU: variant.SKU,
                }));
              }

              return product;
            });

            // Send response with status code 200
            res.status(201).json({
              message: searchname ? `Products retrieved for search: ${searchname}` : 'Products retrieved',
              products,
              totalProductsCount,
              status: 201,
            });
          } catch (error) {
            console.error('Error getting products:', error.message);
            res.status(500).json({ message: 'Failed to get products', status: 500 });
          }
    },


    // getProductsAdminpage: async (req, res) => {
    //     try {
    //         const batchSize = parseInt(req.query.batchSize) || 20; // Default batch size
    //         const skipCount = parseInt(req.query.skip) || 0; // Number of products to skip
    
    //         const products = await Product.find({ status: 'true' })
    //             .sort({ createdAt: -1 })
    //             .skip(skipCount)
    //             .limit(batchSize);
    
    //         const totalProductsCount = await Product.countDocuments({ status: 'true' });
    
    //         res.status(200).json({
    //             message: 'Batch of products retrieved',
    //             products,
    //             totalProductsCount,
    //             status: 201,
    //         });
    //     } catch (error) {
    //         console.error('Error getting products:', error);
    //         res.status(500).json({ message: 'Failed to get products', status: 500 });
    //     }
    // },      

    getProductsHomepageCustomized: async (req, res) => {
        try {
            const batchSize = parseInt(req.query.batchSize) || 20; // Default batch size
            const skipCount = parseInt(req.query.skip) || 0; // Number of products to skip
    
            const products = await Product.find({ status: 'true' })
                .sort({ createdAt: -1 })
                .skip(skipCount)
                .limit(batchSize);
    
            const totalProductsCount = await Product.countDocuments({ status: 'true' });
    
            res.status(200).json({
                message: 'Batch of products retrieved',
                products,
                totalProductsCount,
                status: 201,
            });
        } catch (error) {
            console.error('Error getting products:', error);
            res.status(500).json({ message: 'Failed to get products', status: 500 });
        }
    },
    getProductsAdminpageforcsv: async (req, res) => {
        try {
            // Define the fields to return
            const selectedFields = {
                Gallery_Images: 1,
                Product_summary: 1,
                is_featured: 1,
                brand: 1,
                category: 1,
                condition: 1,
                createdAt: 1,
                name: 1,
                productType: 1,
                producturl: 1,
                status: 1,
                subCategory: 1,
                thumbnail_image: 1,
                updatedAt: 1,
                variantValues: 1,
                _id: 1
            };
    
            // Fetch all products where status is 'true' and select required fields
            const products = await Product.find({ status: 'true' }).select(selectedFields).sort({ createdAt: -1 });
    
            const totalProductsCount = products.length; // Count all retrieved products
    
            res.status(200).json({
                message: 'All products retrieved',
                products,
                totalProductsCount,
                status: 201,
            });
        } catch (error) {
            console.error('Error getting products:', error);
            res.status(500).json({ message: 'Failed to get products', status: 500 });
        }
    },
    
    getAllActiveProductForBlog: async (req, res) => {
            try {
                const products = await Product.aggregate([
                    { $match: { status: true } },
                    {
                        $project: {
                            name: 1,
                            thumbnail_image: 1,
                            is_featured: 1,
                            _id: 1,
                            minPrice: { $min: "$variantValues.Price" },
                            minSalePrice: { $min: "$variantValues.salePrice" },
                            averageRating: { $avg: "$reviewDetails.rating" },
                            condition: 1,
                            category: 1,
                            subCategory: 1,
                            producturl: 1,
                            createdAt: 1,
                            updatedAt: 1,
                        },
                    },
                ]);

                if (!products || products.length === 0) {
                    return res.status(404).json({ message: 'Products not found' });
                }

                return res.status(201).json({ message: 'Products retrieved', products ,status : 201});
            } catch (error) {
                console.error('Error getting products:', error);
                return res.status(500).json({ message: 'Failed to get products' });
            }
        },

    // Optimized endpoint for navbar search suggestions
    getNavbarSuggestions: async (req, res) => {
        try {
            const { q } = req.query; 

            // Validate search query
            if (!q || q.trim().length < 2) {
                return res.status(200).json({
                    message: 'Search query too short',
                    suggestions: [],
                    status: 200
                });
            }

            const limit = Math.min(parseInt(req.query.limit) || 5, 50); // Default to 5 suggestions

            // Every typed word must match (escaped, so "+" / "(" can't break the regex).
            const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const words = q.trim().split(/[\s-]+/).filter(Boolean).slice(0, 8);
            const searchQuery = {
                status: true, // Only active products
                isdeleted: { $ne: true }, // Deleted products used to appear and lead to dead pages
                category: { $not: /accessories/i }, // Exclude products with "Accessories" in category
                $and: words.map((word) => {
                    const re = new RegExp(escapeRe(word), 'i');
                    return {
                        $or: [
                            { name: re },
                            { producturl: re },
                            { condition: re },
                            { brand: re },
                            { subCategory: re },
                        ],
                    };
                }),
            };

            // Fetch minimal fields for suggestions (thumbnail for navbar UI; no category payload)
            const suggestions = await Product.find(searchQuery)
                .select(
                    'name producturl _id thumbnail_image Gallery_Images productType variantValues.variantImages varImgGroup.varImg'
                )
                .limit(limit)
                .lean(); // Use lean() for better performance

            return res.status(200).json({
                message: 'Suggestions retrieved',
                suggestions,
                count: suggestions.length,
                status: 200
            });

        } catch (error) {
            console.error('Error getting navbar suggestions:', error);
            return res.status(500).json({
                message: 'Failed to get suggestions',
                suggestions: [],
                status: 500
            });
        }
    },

    getVariantValuesByProductId: async (req, res) => {
        try {
            const { id } = req.params;

            // Validate product ID
            if (!id) {
                return res.status(400).json({
                    message: 'Product ID is required',
                    status: 400
                });
            }

            // Find product and return only variantValues
            const product = await Product.findById(id).select('variantValues name producturl');

            if (!product) {
                return res.status(404).json({
                    message: 'Product not found',
                    status: 404
                });
            }

            return res.status(200).json({
                message: 'Variant values retrieved successfully',
                productId: product._id,
                productName: product.name,
                productUrl: product.producturl,
                variantValues: product.variantValues || [],
                status: 200
            });

        } catch (error) {
            console.error('Error getting variant values:', error);
            return res.status(500).json({
                message: 'Failed to get variant values',
                status: 500
            });
        }
    },

     getNewProductsAdminpage: async (req, res) => {
        try {
            // Validate and parse query parameters
            const batchSize = Math.max(parseInt(req.query.batchSize), 1) || 20; // Default batch size of 20
            const skipCount = Math.max(parseInt(req.query.skip), 0) || 0;       // Default skip count of 0
            const brandFilter = req.query.brand; // Get brand filter from query parameters

            // Build filter query
            let filterQuery = { isdeleted: { $ne: true } };

            if (brandFilter) {
                filterQuery = applyBrandFilterToQuery(filterQuery, brandFilter);
            }

            const brandLabel = isUnassignedBrandFilter(brandFilter)
              ? 'unassigned brand'
              : brandFilter;

            // Fetch products and count in parallel for better performance
            // Use explicit field selection (faster than exclusion)
            const [productsData, totalProductsCount] = await Promise.all([
              Product.find(filterQuery)
                .select('_id name producturl category subCategory brand condition is_featured status productType variantValues variantNames thumbnail_image Gallery_Images createdAt updatedAt')
                .sort({ createdAt: -1 })
                .skip(skipCount)
                .limit(batchSize)
                .lean(), // Use lean() for better performance
              Product.countDocuments(filterQuery)
            ]);

            // Optimize product processing
            const products = productsData.map(product => {
              // Only include the first gallery image if it exists
              if (product.Gallery_Images?.length > 0) {
                product.Gallery_Images = [product.Gallery_Images[0]];
              }

              // Conditions must be computed before variantValues is trimmed below
              Object.assign(product, summarizeConditions(product));
              delete product.variantNames;

              // Calculate variant count and process variantValues
              const variantCount = product.variantValues?.length || 0;
              const productType = product.productType;

              if (productType) {
                // Add variant count to productType
                productType.variantCount = variantCount;

                // Process based on product type
                if (productType.type === 'single' && variantCount > 0) {
                  // For single products, only include Price and salePrice
                  product.variantValues = product.variantValues.map(v => ({
                    Price: v.Price,
                    salePrice: v.salePrice
                  }));
                } else {
                  // For variant products or empty variantValues, remove completely
                  delete product.variantValues;
                }
              }

              return product;
            });

            // Send response with status code 200
            res.status(201).json({
              message: `Batch of products retrieved${brandFilter ? ` for ${brandLabel}` : ''}`,
              products,
              totalProductsCount,
              status: 201,
            });
          } catch (error) {
            console.error('Error getting products:', error.message);
            res.status(500).json({ message: 'Failed to get products', status: 500 });
          }
    },
    getVariantValuesBynewProductId: async (req, res) => {
        try {
            const { id } = req.params;

            // Validate product ID
            if (!id) {
                return res.status(400).json({
                    message: 'Product ID is required',
                    status: 400
                });
            }

            // Find product and return only variantValues
            const product = await Product.findById(id).select('variantValues name producturl').lean();

            if (!product) {
                return res.status(404).json({
                    message: 'Product not found',
                    status: 404
                });
            }

            // Process variantValues to exclude meta fields
            const cleanedVariants = product.variantValues?.map(variant => {
                const { metaDescription, metaSchemas, metaKeywords, metaTitle, metaImage, ...cleanVariant } = variant;
                return cleanVariant;
            }) || [];

            return res.status(200).json({
                message: 'Variant values retrieved successfully',
                productId: product._id,
                productName: product.name,
                productUrl: product.producturl,
                variantValues: cleanedVariants,
                status: 200
            });

        } catch (error) {
            console.error('Error getting variant values:', error);
            return res.status(500).json({
                message: 'Failed to get variant values',
                status: 500
            });
        }
    },

    // Get Product Central Stats (counts for categories, subcategories, tags)
    getProductCentralStats: async (req, res) => {
        try {
            const ProductCategory = require('../models/productCategories');
            const ProductTag = require('../models/productTags');
            const CategoryDisplayProducts = require('../models/categoryDisplayProducts');

            // Fetch all counts in parallel
            const [
                categories,
                tags,
                displayProducts
            ] = await Promise.all([
                ProductCategory.find().lean(),
                ProductTag.countDocuments(),
                CategoryDisplayProducts.find().lean()
            ]);

            // Calculate subcategories count
            let subcategoriesCount = 0;
            categories.forEach(cat => {
                if (cat.subCategory && Array.isArray(cat.subCategory)) {
                    subcategoriesCount += cat.subCategory.length;
                }
            });

            // Calculate total display products
            let totalDisplayProducts = 0;
            displayProducts.forEach(doc => {
                if (doc.products && Array.isArray(doc.products)) {
                    totalDisplayProducts += doc.products.length;
                }
            });

            // Get published vs unpublished counts
            const publishedCategories = categories.filter(c => c.isPublish).length;
            const publishedTags = await ProductTag.countDocuments({ isPublished: true });

            res.status(200).json({
                message: 'Product central stats retrieved successfully',
                stats: {
                    categories: {
                        total: categories.length,
                        published: publishedCategories,
                        unpublished: categories.length - publishedCategories
                    },
                    subcategories: {
                        total: subcategoriesCount
                    },
                    tags: {
                        total: tags,
                        published: publishedTags,
                        unpublished: tags - publishedTags
                    },
                    displayProducts: {
                        total: totalDisplayProducts,
                        categories: displayProducts.length
                    }
                },
                status: 200
            });
        } catch (error) {
            console.error('Error getting product central stats:', error.message);
            res.status(500).json({ message: 'Failed to get product central stats', status: 500 });
        }
    },

    // Search products by category for frontend display selection
    searchProductsByCategory: async (req, res) => {
        try {
            const { searchname, category, page = 1, limit = 20 } = req.query;
            console.log('Search query:', searchname, 'Category:', category, 'Page:', page, 'Limit:', limit);

            // Validate category parameter
            if (!category || category.trim() === '') {
                return res.status(400).json({
                    message: 'Category is required',
                    products: [],
                    status: 400,
                });
            }

            // Parse pagination parameters
            const pageNum = Math.max(parseInt(page), 1);
            const limitNum = Math.min(Math.max(parseInt(limit), 1), 100); // Max 100 per page
            const skipCount = (pageNum - 1) * limitNum;

            // Build filter query - filter by category
            let filterQuery = {
                status: true,
                category: { $regex: new RegExp(category, 'i') }
            };

            // Add search filter if searchname is provided
            if (searchname && searchname.trim() !== '') {
                filterQuery.$and = [
                    { category: { $regex: new RegExp(category, 'i') } },
                    {
                        $or: [
                            { name: { $regex: new RegExp(searchname, 'i') } },
                            { producturl: { $regex: new RegExp(searchname, 'i') } },
                            { subCategory: { $regex: new RegExp(searchname, 'i') } }
                        ]
                    }
                ];
                // Remove the top-level category filter since it's in $and
                delete filterQuery.category;
            }

            // Fetch products and total count in parallel
            const [products, totalCount] = await Promise.all([
                Product.find(filterQuery)
                    .select('_id name producturl category subCategory brand condition thumbnail_image variantValues productType')
                    .sort({ createdAt: -1 })
                    .skip(skipCount)
                    .limit(limitNum)
                    .lean(),
                Product.countDocuments(filterQuery)
            ]);

            // Process products to include only necessary variant info and stock information
            const processedProducts = products.map(product => {
                let minPrice = null;
                let minSalePrice = null;
                let totalStock = 0;
                let totalVariants = 0;
                let variantsInStock = 0;
                let variantsOutOfStock = 0;
                let variantStocks = [];

                if (product.variantValues && product.variantValues.length > 0) {
                    const prices = product.variantValues.map(v => v.Price).filter(p => p != null);
                    const salePrices = product.variantValues.map(v => v.salePrice).filter(p => p != null);

                    if (prices.length > 0) minPrice = Math.min(...prices);
                    if (salePrices.length > 0) minSalePrice = Math.min(...salePrices);

                    // Calculate stock information
                    totalVariants = product.variantValues.length;
                    product.variantValues.forEach(variant => {
                        const qty = variant.Quantity || 0;
                        totalStock += qty;
                        if (qty > 0) {
                            variantsInStock++;
                        } else {
                            variantsOutOfStock++;
                        }
                        // Include individual variant stock info
                        variantStocks.push({
                            _id: variant._id,
                            name: variant.name,
                            SKU: variant.SKU,
                            quantity: qty,
                            inStock: qty > 0
                        });
                    });
                }

                // Determine overall stock status
                let stockStatus = 'out_of_stock';
                if (totalStock > 0) {
                    if (variantsOutOfStock === 0) {
                        stockStatus = 'in_stock';
                    } else {
                        stockStatus = 'partial_stock';
                    }
                }

                return {
                    _id: product._id,
                    name: product.name,
                    producturl: product.producturl,
                    category: product.category,
                    subCategory: product.subCategory,
                    brand: product.brand,
                    condition: product.condition,
                    thumbnail_image: product.thumbnail_image,
                    minPrice,
                    minSalePrice,
                    productType: product.productType?.type || 'single',
                    // Stock information
                    stock: {
                        totalStock,
                        totalVariants,
                        variantsInStock,
                        variantsOutOfStock,
                        stockStatus,
                        variants: variantStocks
                    }
                };
            });

            // Calculate pagination info
            const totalPages = Math.ceil(totalCount / limitNum);
            const hasNextPage = pageNum < totalPages;
            const hasPrevPage = pageNum > 1;

            // Send response
            res.status(200).json({
                message: searchname ? `Products retrieved for search: ${searchname} in category: ${category}` : `Products retrieved for category: ${category}`,
                products: processedProducts,
                pagination: {
                    currentPage: pageNum,
                    totalPages,
                    totalCount,
                    limit: limitNum,
                    hasNextPage,
                    hasPrevPage
                },
                status: 200,
            });
        } catch (error) {
            console.error('Error searching products by category:', error.message);
            res.status(500).json({ message: 'Failed to search products', status: 500 });
        }
    },

    // Check stock availability for a product or variant
    checkStockAvailability: async (req, res) => {
        try {
            const { productId, variantId } = req.body;

            // Validate required fields
            if (!productId) {
                return res.status(400).json({
                    success: false,
                    message: 'Product ID is required',
                    status: 400
                });
            }

            // Find the product
            const product = await Product.findById(productId).select('name variantValues Quantity productType status');
            // A blank quantity counts as 0 (not buyable). Variants are on unless
            // switched off (status false); older variants have no status field.
            const qtyOf = (v) => {
                const n = Number(v);
                return v === null || v === undefined || v === '' || !Number.isFinite(n) ? 0 : n;
            };
            const variantOn = (v) => v.status !== false && v.status !== 'false';

            if (!product) {
                return res.status(404).json({
                    success: false,
                    message: 'Product not found',
                    status: 404
                });
            }

            let availableQuantity = 0;
            let stockStatus = 'in_stock';
            let productInfo = {
                productId: product._id,
                productName: product.name
            };

            // Check if product has variants
            const hasVariants = product.variantValues && product.variantValues.length > 0;

            if (hasVariants) {
                // Product has variants
                if (variantId) {
                    // Find specific variant by ID
                    const variant = product.variantValues.find(v =>
                        v._id && v._id.toString() === variantId.toString()
                    );

                    if (!variant) {
                        return res.status(404).json({
                            success: false,
                            message: 'Variant not found',
                            status: 404
                        });
                    }

                    availableQuantity = variantOn(variant) ? qtyOf(variant.Quantity) : 0;
                    productInfo.variantId = variant._id;
                    productInfo.variantName = variant.name;
                    productInfo.variantSKU = variant.SKU;

                    // Check variant status
                    if (availableQuantity <= 0) {
                        stockStatus = 'out_of_stock';
                    } else if (availableQuantity <= 5) {
                        stockStatus = 'low_stock';
                    }
                } else {
                    // No variant ID provided, check if single-variant product
                    if (product.variantValues.length === 1) {
                        const variant = product.variantValues[0];
                        availableQuantity = variantOn(variant) ? qtyOf(variant.Quantity) : 0;
                        productInfo.variantId = variant._id;
                        productInfo.variantName = variant.name;
                        productInfo.variantSKU = variant.SKU;

                        if (availableQuantity <= 0) {
                            stockStatus = 'out_of_stock';
                        } else if (availableQuantity <= 5) {
                            stockStatus = 'low_stock';
                        }
                    } else {
                        return res.status(400).json({
                            success: false,
                            message: 'Variant ID is required for multi-variant products',
                            status: 400
                        });
                    }
                }
            } else {
                // Single product without variants
                availableQuantity = qtyOf(product.Quantity);

                if (product.status === false || availableQuantity <= 0) {
                    stockStatus = 'out_of_stock';
                } else if (availableQuantity <= 5) {
                    stockStatus = 'low_stock';
                }
            }

            return res.status(200).json({
                success: true,
                message: 'Stock availability retrieved successfully',
                data: {
                    ...productInfo,
                    availableQuantity,
                    stockStatus,
                    inStock: stockStatus !== 'out_of_stock'
                },
                status: 200
            });

        } catch (error) {
            console.error('Error checking stock availability:', error);
            return res.status(500).json({
                success: false,
                message: 'Failed to check stock availability',
                error: error.message,
                status: 500
            });
        }
    },

    /** Public: curated product sliders on homepage / blog blocks (ids only, active products, max 40). */
    getProductsByIdsPublic: async (req, res) => {
        try {
            const raw = req.query.ids;
            if (!raw || typeof raw !== 'string') {
                return res.status(400).json({
                    message: 'Query parameter ids is required (comma-separated MongoDB ids)',
                    products: [],
                    status: 400,
                });
            }

            const idStrings = raw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 40);
            const validIds = idStrings.filter((id) => mongoose.Types.ObjectId.isValid(id));
            if (validIds.length === 0) {
                return res.status(200).json({
                    message: 'No valid product ids',
                    products: [],
                    status: 200,
                });
            }

            const objectIds = validIds.map((id) => new mongoose.Types.ObjectId(id));
            const found = await Product.find({
                _id: { $in: objectIds },
                status: true,
            })
                .select('_id name producturl category subCategory brand condition thumbnail_image variantValues variantNames reviewDetails')
                .lean();

            const formatCard = (fullProduct) => {
                let minPrice = null;
                let minSalePrice = null;
                let hasStock = false;
                if (fullProduct.variantValues && fullProduct.variantValues.length > 0) {
                    const prices = fullProduct.variantValues.map((v) => v.Price).filter((p) => p != null);
                    const salePrices = fullProduct.variantValues.map((v) => v.salePrice).filter((p) => p != null);
                    if (prices.length > 0) minPrice = Math.min(...prices);
                    if (salePrices.length > 0) minSalePrice = Math.min(...salePrices);
                    hasStock = fullProduct.variantValues.some((v) => (v.Quantity || 0) > 0);
                }
                let averageRating = null;
                if (fullProduct.reviewDetails && fullProduct.reviewDetails.length > 0) {
                    const ratings = fullProduct.reviewDetails.map((r) => r.rating).filter((n) => n != null);
                    if (ratings.length > 0) {
                        averageRating = ratings.reduce((a, b) => a + b, 0) / ratings.length;
                    }
                }
                return {
                    _id: fullProduct._id,
                    name: fullProduct.name,
                    producturl: fullProduct.producturl,
                    category: fullProduct.category,
                    subCategory: fullProduct.subCategory,
                    brand: fullProduct.brand,
                    condition: fullProduct.condition,
                    ...summarizeConditions(fullProduct),
                    thumbnail_image: fullProduct.thumbnail_image,
                    minPrice: minPrice != null ? minPrice : 0,
                    minSalePrice: minSalePrice != null ? minSalePrice : 0,
                    averageRating,
                    hasStock,
                };
            };

            const byId = new Map(found.map((p) => [p._id.toString(), p]));
            const ordered = [];
            for (const idStr of validIds) {
                const p = byId.get(idStr);
                if (p) ordered.push(formatCard(p));
            }

            return res.status(200).json({
                message: 'Products retrieved',
                products: ordered,
                status: 200,
            });
        } catch (error) {
            console.error('Error getProductsByIdsPublic:', error);
            return res.status(500).json({
                message: 'Failed to fetch products',
                products: [],
                status: 500,
            });
        }
    },
};

module.exports = adminProductController