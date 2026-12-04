import * as THREE from "three";
import { EBMLC } from "../Core";
import { E_FLAG_SYMMETRY_NONE, E_FLAG_SYMMETRY_LR, E_FLAG_SYMMETRY_UD, E_FLAG_SYMMETRY_IO, findIndexOfBoneByName, forceBindPoseQuats, getTwistQuaternion } from "../Utils.js";

import { GeometricArmIK } from "./GeometricArmIK.js";
import { LocationBodyArm } from "./LocationBodyArm.js";
import { HandShape } from "./HandShape.js"
import { ExtfidirPalmor } from "./ExtfidirPalmor.js";
import { CircularMotion, DirectedMotion, FingerPlay, WristMotionManager } from "./Motion.js";
import { HandConstellation } from "./HandConstellation.js";
import { ElbowRaise, ShoulderRaise, ShoulderHunch, BodyMovement } from "./ElbowShouldersBodyNMF.js";


// characterConfig is modified by bodyController
class BodyController{
    
    constructor( character, skeleton, characterConfig ){
        this.character = character;
        this.skeleton = skeleton;
        this.computeConfig( characterConfig );

        // -------------- All modules --------------
        forceBindPoseQuats( this.skeleton, true ); // so all modules can setup things in bind pose already
        this.character.updateWorldMatrix( true, true );
        this.right = this._createArm( false );
        this.left = this._createArm( true );
        this.handConstellation = new HandConstellation( this.config.boneMap, this.skeleton, this.config.handLocationsR, this.config.handLocationsL );
        this.bodyMovement = new BodyMovement( this.config, this.skeleton );

        this.dominant = this.right;
        this.nonDominant = this.left;

        this._tempQ_0 = new THREE.Quaternion();
        this._tempQ_1 = new THREE.Quaternion();
        this._tempV3_0 = new THREE.Vector3();
        this._tempV3_1 = new THREE.Vector3();

        this.foreArmFactor = 0.6;
    }

    computeConfig( jsonConfig ){
        // reference, not a copy. All changes also affect the incoming characterConfig
        this.config = jsonConfig.bodyController; 

        this.config.boneMap = jsonConfig.boneMap; // reference, not a copy

        /** Main Avatar Axes in Mesh Coordinates */
        if ( this.config.axes ){ 
            for( let i = 0; i < this.config.axes.length; ++i ){ // probably axes are a simple js object {x:0,y:0,z:0}. Convert it to threejs
                this.config.axes[i] = new THREE.Vector3(  this.config.axes[i].x, this.config.axes[i].y, this.config.axes[i].z ); 
            }
        } else{ 
            // compute axes in MESH coordinates using the the Bind pose ( TPose mandatory )
            // MESH coordinates: the same in which the actual vertices are located, without any rigging or any matrix applied
            this.config.axes = [ new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3() ]; // x,y,z
            let boneMap = this.config.boneMap;
            this.skeleton.bones[ boneMap.Hips ].updateWorldMatrix( true, true ); // parents and children also
    
            let a = (new THREE.Vector3()).setFromMatrixPosition( this.skeleton.boneInverses[ boneMap.LShoulder ].clone().invert() );
            let b = (new THREE.Vector3()).setFromMatrixPosition( this.skeleton.boneInverses[ boneMap.RShoulder ].clone().invert() );
            this.config.axes[0].subVectors( a, b ).normalize(); // x
    
            a = a.setFromMatrixPosition( this.skeleton.boneInverses[ boneMap.BelowStomach ].clone().invert() );
            b = b.setFromMatrixPosition( this.skeleton.boneInverses[ boneMap.Hips ].clone().invert() );
            this.config.axes[1].subVectors( a, b ).normalize(); // y
            
            this.config.axes[2].crossVectors( this.config.axes[0], this.config.axes[1] ).normalize(); // z = cross( x, y )
            this.config.axes[1].crossVectors( this.config.axes[2], this.config.axes[0] ).normalize(); // y = cross( z, x )
        }

        /** Body and Hand Locations */
        // create location point objects and attach them to bones
        function locationToObjects( table, skeleton, symmetry = false ){
            let result = {};
            for( let name in table ){
                let l = table[ name ];
                
                let idx = findIndexOfBoneByName( skeleton, symmetry ? l[0].replace( "Right", "Left" ) : l[0] );
                if ( idx < 0 ){ continue; }
                
                let o = new THREE.Object3D();
                // let o = new THREE.Mesh( new THREE.SphereGeometry(0.3,16,16), new THREE.MeshStandardMaterial( { color: Math.random()*0xffffff }) );
                o.position.copy( l[1] ).applyMatrix4( skeleton.boneInverses[ idx ] ); // from mesh space to bone local space
                
                // check direction of distance vector 
                if ( l[2] ){
                    let m3 = new THREE.Matrix3();
                    m3.setFromMatrix4( skeleton.boneInverses[ idx ] );
                    o.direction = (new THREE.Vector3()).copy( l[2] ).applyMatrix3( m3 );
                }
                
                o.name = name;
                skeleton.bones[ idx ].add( o );
                result[ name ] = o;
            }
            return result;   
        }
        this.config.bodyLocations = locationToObjects( this.config.bodyLocations, this.skeleton, false );
        this.config.handLocationsL = locationToObjects( this.config.handLocationsL ? this.config.handLocationsL : this.config.handLocationsR, this.skeleton, !this.config.handLocationsL ); // assume symmetric mesh/skeleton
        this.config.handLocationsR = locationToObjects( this.config.handLocationsR, this.skeleton, false ); // since this.config is being overwrite, generate left before right

        /** default elbow raise, shoulder raise, shoulder hunch */
        let correctedDefaultAngles = {
            elbowRaise: 0,
            shoulderRaise: [ 0, -5 * Math.PI/180, 45 * Math.PI/180 ], // always present angle, min angle, max angle
            shoulderHunch: [ 0, -10 * Math.PI/180, 55 * Math.PI/180 ], // always present angle, min angle, max angle
        }
        if ( typeof( this.config.elbowRaise ) == "number" ){ correctedDefaultAngles.elbowRaise = this.config.elbowRaise * Math.PI/180; }
        if ( Array.isArray( this.config.shoulderRaise ) ){ 
            for( let i = 0; i < 3 && i < this.config.shoulderRaise.length; ++i ){ 
                correctedDefaultAngles.shoulderRaise[i] = this.config.shoulderRaise[i] * Math.PI/180; 
            } 
            if ( correctedDefaultAngles.shoulderRaise[1] > 0 ){ correctedDefaultAngles.shoulderRaise[1] = 0; }
            if ( correctedDefaultAngles.shoulderRaise[2] < 0 ){ correctedDefaultAngles.shoulderRaise[2] = 0; }
        }
        if ( Array.isArray( this.config.shoulderHunch ) ){ 
            for( let i = 0; i < 3 && i < this.config.shoulderHunch.length; ++i ){ 
                correctedDefaultAngles.shoulderHunch[i] = this.config.shoulderHunch[i] * Math.PI/180; 
            } 
            if ( correctedDefaultAngles.shoulderHunch[1] > 0 ){ correctedDefaultAngles.shoulderHunch[1] = 0; }
            if ( correctedDefaultAngles.shoulderHunch[2] < 0 ){ correctedDefaultAngles.shoulderHunch[2] = 0; }
        }
        this.config.elbowRaise = correctedDefaultAngles.elbowRaise;
        this.config.shoulderRaise = correctedDefaultAngles.shoulderRaise;
        this.config.shoulderHunch = correctedDefaultAngles.shoulderHunch;

        /** finger angle ranges */
        let angleRanges = [ // in case of config...
            [ [ 0, 45*Math.PI/180 ] ],//[ [ 0, Math.PI * 0.2 ], [ 0, Math.PI * 0.5 ], [ 0, Math.PI * 0.4 ], [ 0, Math.PI * 0.4 ] ],  // [ splay, base, mid, high ]
            [ [ 0, 20*Math.PI/180 ], [ 0, Math.PI * 0.5 ], [ 0, Math.PI * 0.6 ], [ 0, Math.PI * 0.5 ] ], // [ splay, base, mid, high ]
            [ [ 0, 20*Math.PI/180 ], [ 0, Math.PI * 0.5 ], [ 0, Math.PI * 0.6 ], [ 0, Math.PI * 0.5 ] ], // [ splay, base, mid, high ]
            [ [ 0, 20*Math.PI/180 ], [ 0, Math.PI * 0.5 ], [ 0, Math.PI * 0.6 ], [ 0, Math.PI * 0.5 ] ], // [ splay, base, mid, high ]
            [ [ 0, 20*Math.PI/180 ], [ 0, Math.PI * 0.5 ], [ 0, Math.PI * 0.6 ], [ 0, Math.PI * 0.5 ] ], // [ splay, base, mid, high ]
        ];
        if ( Array.isArray( this.config.fingerAngleRanges ) ){
            let userAngleRanges = this.config.fingerAngleRanges;
            for( let i = 0; i < angleRanges.length && i < userAngleRanges.length; ++i ){ // for each finger available
                let fingerRanges = angleRanges[i];
                let userFingerRanges = userAngleRanges[i]
                if( !Array.isArray( userFingerRanges ) ){ continue; }
                for( let j = 0; j < fingerRanges.length && j < userFingerRanges.length; ++j ){ // for each range in the finger available
                    let range = fingerRanges[j];
                    let userRange = userFingerRanges[j];
                    if ( !Array.isArray( userRange ) || userRange.length < 2 ){ continue; }
                    let v = userRange[0] * Math.PI / 180; 
                    range[0] = isNaN( v ) ? range[0] : v; 
                    v = userRange[1] * Math.PI / 180; 
                    range[1] = isNaN( v ) ? range[1] : v; 
                }
            }
        }
        this.config.fingerAngleRanges = angleRanges;


    }
    _createArm( isLeftHand = false ){
        return {
            loc: new LocationBodyArm( this.config, this.skeleton, isLeftHand ),
            locMotions: [],
            extfidirPalmor: new ExtfidirPalmor( this.config, this.skeleton, isLeftHand ),
            wristMotion: new WristMotionManager( this.config, this.skeleton, isLeftHand ),
            handshape: new HandShape( this.config, this.skeleton, isLeftHand ),
            fingerplay: new FingerPlay(),
            elbowRaise: new ElbowRaise( this.config, this.skeleton, isLeftHand ),
            shoulderRaise: new ShoulderRaise( this.config, this.skeleton, isLeftHand ),
            shoulderHunch: new ShoulderHunch( this.config, this.skeleton, isLeftHand ),

            needsUpdate: false,
            ikSolver: new GeometricArmIK( this.skeleton, this.config, isLeftHand ),
            locUpdatePoint: new THREE.Vector3(0,0,0),
            _wristBeforeFixQuat: new THREE.Quaternion(0,0,0,1), // stores computed extfidir + palmor before any arm movement applied. Necessary for locBody + handConstellation
            _wristBeforeFixParentsQuat: new THREE.Quaternion(0,0,0,1)
        };
    }

    _resetArm( arm ){
        arm.loc.reset();
        arm.locMotions = [];
        arm.wristMotion.reset();
        arm.handshape.reset();
        arm.fingerplay.reset();
        arm.elbowRaise.reset();
        arm.shoulderRaise.reset();
        arm.shoulderHunch.reset();
        arm.locUpdatePoint.set(0,0,0);
        arm.needsUpdate = false;

        arm.extfidirPalmor.reset();
    }
    
    reset(){

        this.bodyMovement.reset();
        this.handConstellation.reset();
        this._resetArm( this.right );
        this._resetArm( this.left );

        // this posture setting is quite hacky. To avoid dealing with handConstellation shift (not trivial)
        this.newGesture( { type: "gesture", start: 0, attackPeak: 0.1, relax:0.2, end: 0.3, locationBodyArm: "neutral", hand: "RIGHT", distance: 0.0251, srcContact:"HAND_PALMAR", shift:true } );
        this.newGesture( { type: "gesture", start: 0, attackPeak: 0.1, relax:0.2, end: 0.3, locationBodyArm: "neutral", hand: "LEFT",  distance: 0.0251, srcContact:"HAND_PALMAR", shift:true } );
        this.newGesture( { type: "gesture", start: 0, attackPeak: 0.1, relax:0.2, end: 0.3, handshape: "FLAT", mainBend: "ROUND", tco:0.5, thumbshape: "TOUCH", hand: "RIGHT", shift:true } );
        this.newGesture( { type: "gesture", start: 0, attackPeak: 0.1, relax:0.2, end: 0.3, handshape: "FLAT", mainBend: "ROUND", tco:0.75, thumbshape: "TOUCH", hand: "LEFT", shift:true } );
        this.newGesture( { type: "gesture", start: 0, attackPeak: 0.1, relax:0.2, end: 0.3, palmor: "l", hand: "RIGHT", shift: true } );
        this.newGesture( { type: "gesture", start: 0, attackPeak: 0.1, relax:0.2, end: 0.3, palmor: "r", hand: "LEFT", shift: true } );
        this.newGesture( { type: "gesture", start: 0, attackPeak: 0.1, relax:0.2, end: 0.3, extfidir: "dl", hand: "RIGHT", mode: "local", shift:true } );
        this.newGesture( { type: "gesture", start: 0, attackPeak: 0.1, relax:0.2, end: 0.3, extfidir: "dr", hand: "LEFT", mode: "local", shift:true } );
        this.newGesture( { type: "gesture", start: 0, attackPeak: 0.1, relax:0.2, end: 0.3, handConstellation: true, hand: "right", srcContact: "2_mid_palmar", secondSrcContact: "2_pad_palmar", dstContact:"hand_ulnar" } );

        this.update( 0.15 );
        this.left.loc.def.displace.copy( this.handConstellation.curOffsetL ); // hack
        this.right.loc.def.displace.copy( this.handConstellation.curOffsetR ); // hack
        this.update( 1 );
    }

    setDominantHand( isRightHandDominant ){
        if( isRightHandDominant ){ this.dominant = this.right; this.nonDominant = this.left; }
        else{ this.dominant = this.left; this.nonDominant = this.right; }
    }

    _updateLocationMotions( dt, arm ){
        let computeFlag = false;

        let motions = arm.locMotions;
        let resultOffset = arm.locUpdatePoint;
        resultOffset.set(0,0,0);

        // check if any motion is active and update it
        for ( let i = 0; i < motions.length; ++i ){
            if ( motions[i].transition ){
                computeFlag = true;
                resultOffset.add( motions[i].update( dt ) );
            }else{
                motions.splice(i, 1); // removed motion that has already ended
                i--;
            }
        }
        return computeFlag; 
    }

    _updatePreBody( dt, arm ){
        let bones = this.skeleton.bones;

        // reset shoulder, arm, elbow. This way location body, motion and location hand can be safely computed
        bones[ arm.loc.idx.shoulder ].quaternion.set(0,0,0,1);
        bones[ arm.loc.idx.arm ].quaternion.set(0,0,0,1);
        bones[ arm.loc.idx.elbow ].quaternion.set(0,0,0,1);
    
        // overwrite finger rotations
        arm.fingerplay.update(dt); // motion, prepare offsets
        arm.handshape.update( dt, arm.fingerplay.transition ? arm.fingerplay.curBends : null );
      
        // wrist point and twist
        arm.extfidirPalmor.update(dt);
    
        // wrist motion done in arm
        // quat clones done in arm

    }

    _updateArmPostBody( dt, arm ){

        // update arm posture world positions but do not commit results to the bones, yet.
        arm.loc.update( dt );
        let motionsRequireUpdated = this._updateLocationMotions( dt, arm );

        arm.elbowRaise.update( dt );
        arm.shoulderRaise.update( dt );
        arm.shoulderHunch.update( dt );

        // done here so if location is in update mode, the wrist motion does not get stuck in the location.
        // TODO - could be a controllable parameter 
        // wristmotion. ADD rotation to wrist
        arm.wristMotion.update(dt); // wrist - add rotation
        // backup the current wrist quaternion, before any arm rotation is applied. See fixquat function
        {
            let bones = this.skeleton.bones;

            let b = bones[ arm.loc.idx.wrist ].parent;
            arm._wristBeforeFixParentsQuat.set(0,0,0,1);
            while( b.isBone ){
                arm._wristBeforeFixParentsQuat.premultiply(b.quaternion);
                b = b.parent;
            }
        }
        arm._wristBeforeFixQuat.copy( arm.extfidirPalmor.wristBone.quaternion );

        arm.needsUpdate = motionsRequireUpdated | arm.fingerplay.transition | arm.handshape.transition | arm.wristMotion.transition | arm.extfidirPalmor.transition | arm.loc.transition | arm.elbowRaise.transition | arm.shoulderRaise.transition | arm.shoulderHunch.transition;
    }

    update( dt ){
        // if ( !this.bodyMovement.transition && !this.right.needsUpdate && !this.left.needsUpdate && !this.handConstellation.transition ){ 
        //     return;
        // }
        
        // this.skeleton.pose(); // TODO, this might be necessary to reset children of ShoulderUnion for a correct reset when doing humanizerbody. Quaternions could be precomputed
        
        this.preBodyNeckQuat = new THREE.Quaternion(0,0,0,1);
        let bone = this.skeleton.bones[ this.config.boneMap["Neck"]];
        while (bone && bone.isBone){
            this.preBodyNeckQuat.premultiply(bone.quaternion);
            bone = bone.parent;
        }

        this.bodyMovement.forceBindPose();
        
        this._updatePreBody( dt, this.right );
        this._updatePreBody( dt, this.left );
        
        this.bodyMovement.update( dt, 0, 0, 0 );

        this._updateArmPostBody( dt, this.right );
        this._updateArmPostBody( dt, this.left );
        
        if ( this.handConstellation.transition ){ 
            // 2 iks, one for body positioning and a second for hand constellation + motion
            // if only points in hand were used in handConstellation, the first ik could be removed. But forearm-elbow-upperarm locations require 2 iks

            // compute locBody and fix wrist quaternion (forearm twist correction should not be required. Disable it and do less computations)
            // using loc.cur without motions. Compute handConstellation with raw locBody
            this.right.ikSolver.reachTarget( this.right.loc.cur, this.right.elbowRaise.curValue, this.right.shoulderRaise.curValue, this.right.shoulderHunch.curValue, false ); //ik without aesthetics. Aesthetics might modify 
            this.left.ikSolver.reachTarget( this.left.loc.cur, this.left.elbowRaise.curValue, this.left.shoulderRaise.curValue, this.left.shoulderHunch.curValue, false );
            this._fixArmQuats( this.right, false );
            this._fixArmQuats( this.left, false );

            // handconstellation update, add motions and ik
            this.handConstellation.update( dt );
            this.right.locUpdatePoint.add( this.handConstellation.curOffsetR ); // HandConstellation + motions
            this.left.locUpdatePoint.add( this.handConstellation.curOffsetL ); // HandConstellation + motions
        }

        // if only location body and motions. Do only 1 ik per arm
        this.right.locUpdatePoint.add( this.right.loc.cur );
        this.left.locUpdatePoint.add( this.left.loc.cur );

        this.right.ikSolver.reachTarget( this.right.locUpdatePoint, this.right.elbowRaise.curValue, this.right.shoulderRaise.curValue, this.right.shoulderHunch.curValue, true ); // ik + aesthetics
        this.left.ikSolver.reachTarget( this.left.locUpdatePoint, this.left.elbowRaise.curValue, this.left.shoulderRaise.curValue, this.left.shoulderHunch.curValue, true ); // ik + aesthetics
    
        // this._fixArmQuats( this.right, true );
        // this._fixArmQuats( this.left, true );
        this._humanizerBody(dt); // update body extra rotations but do not apply
        this._humanizerBodyApply(); // apply from previous frame so arms, handconstellation and ik work 


        this.right.ikSolver.reachTarget( this.right.locUpdatePoint, this.right.elbowRaise.curValue, this.right.shoulderRaise.curValue, this.right.shoulderHunch.curValue, true ); // ik + aesthetics
        this.left.ikSolver.reachTarget( this.left.locUpdatePoint, this.left.elbowRaise.curValue, this.left.shoulderRaise.curValue, this.left.shoulderHunch.curValue, true ); // ik + aesthetics
        this._fixArmQuats( this.right, true );
        this._fixArmQuats( this.left, true );

    }
    
    _humanizerArm(dt){
        return;
        if ( !this.humanizerArmParams ){
            this.humanizerArmParams = {};
            this.humanizerArmParams.bodyOffset = [0,0,0]; // tilt_fb, tilt_lr, rotate_lr
            this.humanizerArmParams.wristSpeeds = [new THREE.Vector3(0,0,0), new THREE.Vector3(0,0,0)]; // right left
            this.humanizerArmParams.wristPos = [new THREE.Vector3(0,0,0), new THREE.Vector3(0,0,0)]; // right left

            window.maxAcceleration = 15;
            window.speedReduction = 20;
            window.overshootAngle =  Math.cos(60*Math.PI/180);
        }

        let rightSpeed = new THREE.Vector3();
        let leftSpeed = new THREE.Vector3();

        rightSpeed.subVectors( this.right.locUpdatePoint, this.humanizerArmParams.wristPos[0] ).divideScalar( dt + 0.00001 );
        leftSpeed.subVectors( this.left.locUpdatePoint, this.humanizerArmParams.wristPos[1] ).divideScalar( dt + 0.00001 );


        let rightOvershoot = rightSpeed.clone().normalize().dot(this.humanizerArmParams.wristSpeeds[0].clone().normalize()); // following path >0,    overshooting < 0
        rightOvershoot = -Math.min(rightOvershoot - window.overshootAngle, 0) / (1+window.overshootAngle);
        let leftOvershoot = leftSpeed.clone().normalize().dot(this.humanizerArmParams.wristSpeeds[1].clone().normalize()); // following path >0,    overshooting < 0
        leftOvershoot = -Math.min(leftOvershoot - window.overshootAngle, 0) / (1+window.overshootAngle);
        
        let lenRSpeed = rightSpeed.length();
        let lenLSpeed = leftSpeed.length();
        if ( lenRSpeed > 0.00001){
            let srclensped = this.humanizerArmParams.wristSpeeds[0].length();
            this.humanizerArmParams.wristSpeeds[0].multiplyScalar( Math.max(0, srclensped - (window.speedReduction*rightOvershoot*dt)) / srclensped);
            rightSpeed.multiplyScalar( Math.max(0, lenRSpeed - (window.speedReduction*rightOvershoot*dt)) / lenRSpeed);
        }

        if ( lenLSpeed > 0.00001){
            let srclensped = this.humanizerArmParams.wristSpeeds[1].length();
            this.humanizerArmParams.wristSpeeds[1].multiplyScalar( Math.max(0, srclensped - (window.speedReduction*leftOvershoot*dt)) / srclensped);
            leftSpeed.multiplyScalar( Math.max(0, lenLSpeed - (window.speedReduction*leftOvershoot*dt)) / lenLSpeed);
        }

        let rightAcceleration = new THREE.Vector3();
        let leftAcceleration = new THREE.Vector3();
        rightAcceleration.subVectors( rightSpeed, this.humanizerArmParams.wristSpeeds[0] ).divideScalar( dt + 0.0001 );
        leftAcceleration.subVectors( leftSpeed, this.humanizerArmParams.wristSpeeds[1] ).divideScalar( dt + 0.0001 );

        let lenRightAcc = rightAcceleration.length();
        let lenLeftAcc = leftAcceleration.length();
        if( lenRightAcc > window.maxAcceleration ){
            rightAcceleration.divideScalar(lenRightAcc).multiplyScalar(window.maxAcceleration);
            rightSpeed.copy(this.humanizerArmParams.wristSpeeds[0]).addScaledVector( rightAcceleration, dt );
            
            this.right.locUpdatePoint.copy(this.humanizerArmParams.wristPos[0]);
            this.right.locUpdatePoint.addScaledVector( rightSpeed, dt );

        }
        if( lenLeftAcc > window.maxAcceleration ){
            leftAcceleration.divideScalar(lenLeftAcc).multiplyScalar(window.maxAcceleration);
            leftSpeed.copy(this.humanizerArmParams.wristSpeeds[1]).addScaledVector( leftAcceleration, dt );
            
            this.left.locUpdatePoint.copy(this.humanizerArmParams.wristPos[1]);
            this.left.locUpdatePoint.addScaledVector( leftSpeed, dt );
        }

        this.humanizerArmParams.wristPos[0].copy( this.right.locUpdatePoint );
        this.humanizerArmParams.wristPos[1].copy( this.left.locUpdatePoint );

       
        this.humanizerArmParams.wristSpeeds[0].copy(rightSpeed);
        this.humanizerArmParams.wristSpeeds[1].copy(leftSpeed);

        // console.log(this.humanizerArmParams.wristPos[0], rightNormPos, this.humanizerArmParams.wristSpeeds[0], rightAcceleration, lenRightAcc )

    }
    // executed after all instructions are computed
    _humanizerBody(dt){
        if ( !this.humanizerParams ){
            this.humanizerParams = {};
            this.humanizerParams.wristPosCombined = new THREE.Vector3(0,0,0);

            window.frotLatElbow = 40; 
            window.frotForElbow = 10; 
            window.frotSpeed = 1; //0.5;
            window.fforwPos = 2;
            window.fforwSpeed = 0.2; 
            window.fforwNoise = 0.02;
            window.fforwNoiseMaxAngle = 2;
            window.applyInvert = true;
        
            this.humanizerParams.accVRot = 0;
            this.humanizerParams.accVForw = 0;

            window.damping = 10;
            window.speed = new THREE.Vector3();
        }
        
        if( !window.testPerlinData){
            window.testPerlinData = {
                gradients: [-0.9662977762,0.03317109224,-0.7565740658,-0.5780645254,-0.5294255769,-0.1862941574,-0.5210469429,-0.628531652,0.4461007155,0.4314764308,-0.9203655247,-0.8996077116,0.683519845,-0.8278205991,-0.4888537938,0.8393797821,-0.5134105715,-0.2805266822,-0.6775420058,0.2315228677,-0.364869834,0.04611284772,-0.5823323529,0.9865640178,0.3561250213,-0.1930721665,-0.3807334061,0.5289868793,0.6444553423,0.5556769685,0.6512146895,-0.6373041638,0.9655163232,-0.58235152,-0.5949705141,0.3524384018,0.5179365885,0.6375698735,0.1292673742,0.2331970706],
                deltaTimePerNode: 1,

                generateNoise: function(numNodes){
                    this.gradients.length = [];
                    for( let i =0; i < numNodes; ++i){
                        this.gradients.push( Math.random() * 2 - 1 );
                    }
                    // this.gradients= [0.6630436134,0.04274543191,-0.5181037583, -0.14021685396569472];
                },

                fromLinearToPingPong: function(linearIdx){
                    let loopi = Math.floor(linearIdx / this.gradients.length);
                    let ppidx = linearIdx % this.gradients.length;
                    if ( loopi % 2 == 1){ // moving from end to start in the gradients
                        ppidx = (this.gradients.length-1)-ppidx;
                    }
                    return ppidx;
                },

                smootherstep: function(t){
                    return 6*t**5 - 15*t**4 + 10*t**3;
                },

                sampleTime: function(time){
                    // inspired from https://observablehq.com/@bensimonds/perlin-noise
                    // inspired from https://joeiddon.github.io/projects/javascript/perlin.html
                    
                    let locf = time / this.deltaTimePerNode; // normalize time to float bin indices
                    let loci = Math.trunc(locf); // convert float to int bin indices

                    let lowToken = loci % this.gradients.length;
                    let highToken = (loci+1) % this.gradients.length;

                    let interpF = locf-loci; // get interpolation factor. Simply remove int from float bin index

                    let lowV = this.gradients[lowToken];
                    let highV = this.gradients[highToken];

                    let dotLow = lowV;//* interpF;
                    let dotHigh = highV;//* (interpF-1);

                    let f = this.smootherstep(interpF);
                    return dotLow * (1-f) + dotHigh * (f);
                }
            };
            // window.testPerlinData.generateNoise(40);
            window.testPerlinData.deltaTimePerNode = 1;
            window.testPerlinData.elapsedTime = 0;
            window.testPerlinData.acc = 0;

        }

        // update body offset
        this.right.ikSolver.shoulderBone.updateWorldMatrix(true);
        this.left.ikSolver.shoulderBone.updateWorldMatrix(true);
        let ar = this.skeleton.bones[ this.config.boneMap["RArm"]].getWorldPosition(new THREE.Vector3());
        let al = this.skeleton.bones[ this.config.boneMap["LArm"]].getWorldPosition(new THREE.Vector3());
        let er = this.skeleton.bones[ this.config.boneMap["RElbow"]].getWorldPosition(new THREE.Vector3());
        let el = this.skeleton.bones[ this.config.boneMap["LElbow"]].getWorldPosition(new THREE.Vector3());
        let wr = this.skeleton.bones[ this.config.boneMap["RWrist"]].getWorldPosition(new THREE.Vector3());
        let wl = this.skeleton.bones[ this.config.boneMap["LWrist"]].getWorldPosition(new THREE.Vector3());
        let s = this.skeleton.bones[ this.config.boneMap["ShouldersUnion"]].getWorldPosition(new THREE.Vector3());
        let lateral_dir = new THREE.Vector3();
        let forward_dir = new THREE.Vector3();
        let up_dir = new THREE.Vector3();
        lateral_dir.subVectors(al,ar);
        let lateralSize = lateral_dir.length(); // should not be zero
        lateral_dir.divideScalar(lateralSize); // normalize
        forward_dir.subVectors(s,al);
        forward_dir.cross(lateral_dir).normalize();
        up_dir.crossVectors(forward_dir, lateral_dir);

        let relbowdir = (new THREE.Vector3()).subVectors(er, ar).normalize();
        let lelbowdir = (new THREE.Vector3()).subVectors(el, al).normalize();
        let rwristdir = (new THREE.Vector3()).subVectors(wr, ar).divideScalar(this.right.loc.worldArmSize);
        let lwristdir = (new THREE.Vector3()).subVectors(wl, al).divideScalar(this.left.loc.worldArmSize);

        let speed = new THREE.Vector3();
        speed.addVectors(lwristdir, rwristdir).sub(this.humanizerParams.wristPosCombined).divideScalar(dt + 0.00001);
        this.humanizerParams.wristPosCombined.addVectors(lwristdir, rwristdir);

      
        // https://blog.pkh.me/p/41-fixing-the-iterative-damping-interpolation-in-video-games.html
        let dampingRate = Math.exp(-dt*window.damping);
        window.speed.lerp(speed, 1- dampingRate);
        speed.copy(window.speed);


        let dotLatElbowR = relbowdir.dot(lateral_dir);
        let dotLatElbowL = lelbowdir.dot(lateral_dir);
        let dotForElbowR = relbowdir.dot(forward_dir);
        let dotForElbowL = lelbowdir.dot(forward_dir);
        let dotLatSpeed = speed.dot(lateral_dir)* window.frotSpeed;

              
        let vRotRight = 
            Math.abs(dotLatElbowR*dotLatElbowR) * (dotLatElbowR > 0 ? 1 : -0.25) * window.frotLatElbow +
            Math.abs(dotForElbowR*dotForElbowR*dotForElbowR) * (dotForElbowR > 0 ? 1 : -0.25) * window.frotForElbow;
        
        let vRotLeft = 
            Math.abs(dotLatElbowL*dotLatElbowL) * (dotLatElbowL < 0 ? -1 : 0.25) * window.frotLatElbow + 
            Math.abs(dotForElbowL*dotForElbowL*dotForElbowL) * (dotForElbowL > 0 ? -1 : 0.25) * window.frotForElbow;        

        let vrot =
            vRotRight + 
            vRotLeft +
            Math.min(2, Math.max(-2, (-1)*dotLatSpeed*dotLatSpeed*Math.sign(dotLatSpeed) ) );

        
            
        window.elapsedTime += dt;
        let pnoise = window.testPerlinData.sampleTime( window.testPerlinData.elapsedTime );

        let dotForWrists = this.humanizerParams.wristPosCombined.dot(forward_dir) * window.fforwPos / 2;
        let dotUpSpeed = speed.dot(up_dir) * window.fforwSpeed;
        
        let vrotSpeed = (vrot-this.humanizerParams.accVRot) / (dt+0.00001);
        vrotSpeed = window.testPerlinData.acc * dampingRate + vrotSpeed * (1-dampingRate);
        window.testPerlinData.acc = vrotSpeed;
        vrotSpeed = Math.min(1, Math.max(-1, vrotSpeed * window.fforwNoise ) );
        let vforwNoise = pnoise * vrotSpeed;

        let vforw = 
            dotForWrists * dotForWrists * dotForWrists +
            Math.min(2, Math.max(-2, (-1) * dotUpSpeed * dotUpSpeed * Math.sign(dotUpSpeed) )) + 
            window.fforwNoiseMaxAngle * vforwNoise;//*vforwNoise*Math.sign(vforwNoise);


        this.humanizerParams.accVRot = vrot;
        this.humanizerParams.accVForw = vforw;
    }

    _humanizerBodyApply(){
        // commit rotations to avatar
        let bodyQuat = new THREE.Quaternion(0,0,0,1);
        let bone = this.skeleton.bones[ this.config.boneMap["ShouldersUnion"]];
        while (bone && bone.isBone){
            bodyQuat.premultiply(bone.quaternion);
            bone = bone.parent;
        }

        // recompute current body movement taking into account the new offsets. Offset could be manually computed instead of using bodyMovement
        this.bodyMovement.forceBindPose();
        this.bodyMovement.update( 0, this.humanizerParams.accVRot * Math.PI/180, this.humanizerParams.accVForw * Math.PI/180, 0  );
        
        // Body changed. Wrists should be in the same location as with the raw BodyMovement. Offset rotation needs to be subtracted from shoulders
        // Assuming ShouldersUnion is the parent of Shoulders (which is not necessarily true for all avatars)
        let postBodyQuat = new THREE.Quaternion(0,0,0,1);
        bone = this.skeleton.bones[ this.config.boneMap["ShouldersUnion"]];
        while (bone && bone.isBone){
            postBodyQuat.premultiply(bone.quaternion);
            bone = bone.parent;
        }
        let offsetQuatShouldersUnion = postBodyQuat.clone().premultiply(bodyQuat.invert());
        offsetQuatShouldersUnion.invert();

        postBodyQuat = new THREE.Quaternion(0,0,0,1);
        bone = this.skeleton.bones[ this.config.boneMap["Neck"]];
        while (bone && bone.isBone){
            postBodyQuat.premultiply(bone.quaternion);
            bone = bone.parent;
        }
        let offsetQuatShouldersUnionNeck = postBodyQuat.clone().premultiply(this.preBodyNeckQuat.invert());
        offsetQuatShouldersUnionNeck.invert();

        if  (window.applyInvert){
            this.skeleton.bones[ this.config.boneMap["LShoulder"] ].quaternion.premultiply(offsetQuatShouldersUnion);
            this.skeleton.bones[ this.config.boneMap["RShoulder"] ].quaternion.premultiply(offsetQuatShouldersUnion);
            this.skeleton.bones[ this.config.boneMap["Neck"] ].quaternion.premultiply(offsetQuatShouldersUnionNeck);
        }
    }


    /* TODO
        do not take into account bind quats
        Upperarm twist correction, forearm twist correction, wrist correction
    */
    _fixArmQuats( arm, fixForearm = false ){
        let q0 = this._tempQ_0;
        this._tempQ_1;
        let bones = this.skeleton.bones;
        let fa = arm.extfidirPalmor.twistAxisForearm;       // forearm axis
        let fq = arm.extfidirPalmor.forearmBone.quaternion; // forearm quat
        let wa = arm.extfidirPalmor.twistAxisWrist;         // wrist axis
        let wq = arm.extfidirPalmor.wristBone.quaternion;   // wrist quat

        // --- Wrist ---
        // wrist did not know about arm quaternions. Compensate them (instead of recomputing the extfidir and palmor)
        {
            // quaternions previous shoulder, arm, elbow = ps pa pe. In this pose, the extfidir & palmor was computed
            // quaternions real after ik shoulder, arm elbow = rs ra re. After ik, hand is no longer pointing towards extfidir & palmor
            // Objective: compute the local offset from previous to real, invert it and add it to the wrist. This compensates the offset and fixes the wrist direction
            // delta = inv(ps, pa, pe) (rs, ra, re) --> inv(delta) = inv( ipe ipa ips (rs, ra, re)) = ire ira irs ps pa pe = inv(rs ra re) (ps pa pe)
            // loop: generalise for any bone structure. Can be extended until root (hips) if needed  
            let b = bones[ arm.loc.idx.wrist ].parent;
            q0.set(0,0,0,1);
            // while( b.isBone && b != bones[ arm.loc.idx.shoulder ].parent ){
            while( b.isBone ){
                q0.premultiply(b.quaternion);
                b = b.parent;
            }

            q0.invert().multiply( arm._wristBeforeFixParentsQuat );
            wq.copy( q0 ).multiply( arm._wristBeforeFixQuat );  
        }
        
        if ( !fixForearm ){ return } // whether to correct forearm twisting also

        // --- Forearm ---       
        let poseV = this._tempV3_0;   
        poseV.copy( arm.extfidirPalmor.elevationAxis );
        getTwistQuaternion( wq, wa, q0 );
        poseV.applyQuaternion( q0 ); // add current twisting
        getTwistQuaternion( arm.ikSolver.bindQuats.wrist, wa, q0 );
        poseV.applyQuaternion( q0.invert() ); // do not take into account possible bind twisting (could be removed if avatar is ensured to not have any twist in bind)

        // get angle, angle sign and ajust edge cases
        let angle = Math.acos( poseV.dot( arm.extfidirPalmor.elevationAxis ) );
        this._tempV3_1.crossVectors( arm.extfidirPalmor.elevationAxis, poseV );
        if ( this._tempV3_1.dot( arm.extfidirPalmor.twistAxisWrist ) < 0 ){ angle *= -1; }
        if ( arm == this.right && angle < -2.61 ){ angle = Math.PI*2 + angle; } // < -150
        if ( arm == this.left && angle > 2.61 ){ angle = -Math.PI*2 + angle; } // > 150
        
        // do not apply all twist to forearm as it may look bad on the elbow (assuming one-bone forearm)
        angle *= this.foreArmFactor;
        q0.setFromAxisAngle( fa, angle );
        fq.multiply( q0 ); // forearm
        wq.premultiply( q0.invert() ); // wrist did not know about this twist, undo it
    }


    _newGestureArm( bml, arm, symmetry = E_FLAG_SYMMETRY_NONE ){
        if ( bml.locationBodyArm ){ // when location change, cut directed and circular motions
            // this.bodyMovement.forceBindPose();
            arm.loc.newGestureBML( bml, symmetry, arm.locUpdatePoint );
            arm.locMotions = [];
            this.handConstellation.cancelArm( arm == this.right ? 'R' : 'L' );
            // this.bodyMovement.forceLastFramePose();
        }
        if ( bml.motion ){
            let m = null;
            let str = typeof( bml.motion ) == "string" ? bml.motion.toUpperCase() : "";
            if ( str == "FINGERPLAY"){ m = arm.fingerplay; }
            else if ( str == "WRIST"){ m = arm.wristMotion; }
            else if ( str == "DIRECTED"){ m = new DirectedMotion(); arm.locMotions.push(m); }
            else if ( str == "CIRCULAR"){ m = new CircularMotion(); arm.locMotions.push(m); }
            
            if( m ){ 
                m.newGestureBML( bml, symmetry );
            }
        }
        if ( bml.palmor || bml.extfidir ){
            arm.extfidirPalmor.newGestureBML( bml, symmetry );
        }
        if ( bml.handshape ){
            arm.handshape.newGestureBML( bml, symmetry );
        } 
        if ( bml.hasOwnProperty( "shoulderRaise" ) ){
            arm.shoulderRaise.newGestureBML( bml, symmetry );
        }
        if ( bml.hasOwnProperty( "shoulderHunch" ) ){
            arm.shoulderHunch.newGestureBML( bml, symmetry );
        }
        if ( bml.hasOwnProperty( "elbowRaise" ) ){
            arm.elbowRaise.newGestureBML( bml, symmetry );
        }

        arm.needsUpdate = true;
    }

    /**
    * lrSym: (optional) bool - perform a symmetric movement. Symmetry will be applied to non-dominant hand only
    * udSym: (optional) bool - perform a symmetric movement. Symmetry will be applied to non-dominant hand only
    * ioSym: (optional) bool - perform a symmetric movement. Symmetry will be applied to non-dominant hand only
    * hand: (optional) "RIGHT", "LEFT", "BOTH". Default right
    * shift: (optional) bool - make this the default position. Motions not affected
    */
    newGesture( bml ){

        bml.start = bml.start || 0;
        bml.end = bml.end || bml.relax || bml.attackPeak || (bml.start + 1);
        bml.attackPeak = bml.attackPeak || ( ( bml.end - bml.start ) * 0.25 + bml.start );
        bml.relax = bml.relax || ( (bml.end - bml.attackPeak) * 0.5 + bml.attackPeak );

        // symmetry: bit0 = lr, bit1 = ud, bit2 = io
        let symmetryFlags = bml.lrSym ? E_FLAG_SYMMETRY_LR : E_FLAG_SYMMETRY_NONE;
        if (bml.udSym) { symmetryFlags |= E_FLAG_SYMMETRY_UD; }
        if (bml.ioSym) { symmetryFlags |= E_FLAG_SYMMETRY_IO; }

        if ( typeof( bml.hand ) == "string" ){ bml.hand = bml.hand.toUpperCase(); }
        
        if ( bml.config ){
            let c = bml.config;
            if ( c.dominant ){ this.setDominantHand( c.dominant == "RIGHT" ); }
            if ( c.handshapeBendRange ){ 
                this.left.handshape.setBendRange( handshapeBendRange );
                this.right.handshape.setBendRange( handshapeBendRange );
            }
            //...
        }

        if ( bml.handConstellation ){
            this.handConstellation.newGestureBML( bml, this.dominant == this.right ? 'R' : 'L' );
        }

        if ( bml.bodyMovement ){
            this.bodyMovement.newGestureBML( bml );
        }

        switch ( bml.hand ){
            case "RIGHT" :             
                this._newGestureArm( bml, this.right, ( this.dominant == this.right ) ? E_FLAG_SYMMETRY_NONE : symmetryFlags ); 
                break;
            case "LEFT" : 
                this._newGestureArm( bml, this.left, ( this.dominant == this.left ) ? E_FLAG_SYMMETRY_NONE : symmetryFlags ); 
                break;
            case "BOTH" : 
                this._newGestureArm( bml, this.dominant, E_FLAG_SYMMETRY_NONE ); 
                this._newGestureArm( bml, this.nonDominant, symmetryFlags ); 
                break;
            case "NON_DOMINANT" : 
                this._newGestureArm( bml, this.nonDominant, symmetryFlags ); 
                break;
            case "DOMINANT": 
            default:
                this._newGestureArm( bml, this.dominant, E_FLAG_SYMMETRY_NONE ); 
                break;
        }

    }


}

EBMLC.BodyController = BodyController;

export { BodyController };