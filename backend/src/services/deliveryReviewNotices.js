'use strict';
const {enqueueAccountOperationNotifications:enqueue}=require('./accountOperationNotificationOutbox');
async function enqueueReview(client,{operationId,buyerId,sellerId},env=process.env){
    if(env.IS_DEMO_ENV!=='true'||env.WINTON_ENVIRONMENT_ID!=='demo')throw Error('Solo Demo');
    for(const [eventType,recipientUserId] of [['delivery_seller_review',sellerId],['delivery_buyer_review',buyerId]]){
        await enqueue(client,{eventType,recipientUserId,transitionReference:'delivery:'+operationId,
            payload:{reference:operationId}},env);
    }
}
module.exports={enqueueReview};
