import {Router} from 'express';
import {listProductReviews,confirmProductReview} from '../services/maintenanceProductReview.js';
export const maintenanceProductsRouter=Router();
maintenanceProductsRouter.get('/manutencao/produtos-erp',async(req,res,next)=>{
  try{res.json(await listProductReviews(req.query));}catch(error){next(error);}
});
maintenanceProductsRouter.post('/manutencao/produtos-erp/confirmar',async(req,res,next)=>{
  try{res.status(201).json(await confirmProductReview(req.body,req.user));}catch(error){next(error);}
});
