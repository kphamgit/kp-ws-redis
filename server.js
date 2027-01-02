const Redis = require("ioredis");
require("dotenv").config(); // Load environment variables from .env file

const WebSocket = require("ws");
//const wss = new WebSocket.Server({ port: 8080 });
const PORT = process.env.PORT || 8080; // Use PORT from environment variable or default to 8080
const wss = new WebSocket.Server({ port: PORT }); // either PORT from .env or 
// assigned automatically by hosting provider (e.g., Heroku) when deployed

// Create Redis clients with TLS options
/*
const redisOptions = {
    tls: {
      rejectUnauthorized: false, // Allow self-signed certificates
    },
  };
  */

  //console.log("Running in environment: ", process.env.NODE_ENV);

  // 1. Determine the URL: Use RedisCloud in prod, or Localhost in dev
  const redisUrl = process.env.REDISCLOUD_URL || 'redis://127.0.0.1:6379';
  
  // 2. Setup options
  const options = {
      // Redis Cloud handles TLS normally, so we usually don't need 
      // the 'rejectUnauthorized' hack we needed for Heroku's native store.
      // However, keeping a retry strategy is good practice.
      retryStrategy: (times) => Math.min(times * 50, 2000)
  };
  
  const redis = new Redis(redisUrl, options);
  const subscriber = new Redis(redisUrl, options);
  
  redis.on('ready', async () => {
    // Only the host and port: the URL holds the password, which must not go to the logs.
    let redisHost = 'Redis';
    try { const u = new URL(redisUrl); redisHost = `${u.hostname}:${u.port}`; } catch { /* keep 'Redis' */ }
    console.log(`🚀 Redis connected to: ${redisHost}`);
    try {
      await redis.call('FT.CREATE', 'user_idx', 'ON', 'JSON', 'PREFIX', '1', 'user:', 'SCHEMA',
        '$.name', 'AS', 'name', 'TEXT',
        '$.live_question_number', 'AS', 'live_question_number', 'NUMERIC',
        '$.live_total_score', 'AS', 'live_total_score', 'NUMERIC',
        '$.is_logged_in', 'AS', 'is_logged_in', 'TAG'
      );
      console.log('Created user_idx');
    } catch (e) {
      if (e.message.includes('Index already exists')) {
        console.log('user_idx already exists, skipping');
      } else {
        console.error('Failed to create user_idx:', e);
      }
    }
  });

  // Subscribe to the "notifications" channel to receive messages published to that channel
  // from Django
  subscriber.subscribe("notifications", (err, count) => {
    if (err) {
      console.error("Failed to subscribe: ", err);
    } else {
      console.log(`Subscribed to ${count} channel(s). Listening for messages on the 'notifications' channel.`);
    }
  });

  // const publisher = new Redis(redisUrl, options);  // 
  // kpham: Don't try to use a "Publisher" client in Node.js unless Node.js itself needs to shout to other services. 
  // In my setup, Django is the Publisher and Node.js is the Subscriber. 
  // to GET and SET Redis data, use the regular client, which is redis defined above.
/*
// Right now, receiving FOUR kinds of messages via this channel from Django:
//    1) live_score (Django processes the live question attemp, calculate live score and publich to Redis)
//    2) live_quiz_id (Django receive an http api call from client to start a live quiz with a quiz_id,
// then it will validate the quiz_id and publish it to Redis if it's valid, so that all clients will know a live quiz has started and what quiz_id it is)
// otherwise, it will send an http error reponse back to the client
//    3) live_question_number (Django receives an http api call from client when a teacher sends
//  live quiz question and (together with quiz_id). Then Django will validate the quiz_id and question_number,
// and publish the live_question_number to Redis if it's valid, so that all clients will know a new live quiz question has been sent out and what the question number is)
//    4) live_question_retrieved. Django receives an http api call with quiz_id and question_number included from client when a
  */
  
subscriber.on("message", async (channel, message) => {
  //console.log(`Received notification from Redis channel ${channel}: ${message}`);
  
  let parsedMessage;
  try {
    parsedMessage = JSON.parse(message);  // parse message as JSON string into a JavaScript object
    //console.log("Parsed notification message: ", parsedMessage);
    if( parsedMessage.message_type === "live_quiz_id") {
      // kpham: note that live_quiz_is HAD BEEN saved to Redis store by Django before publishing the live_quiz_id message to Redis channel, so we can safely retrieve it here if needed.
      //console.log("Received live_quiz_id notification from Redis. ", parsedMessage);
      if (parsedMessage.target_group) {
        await sendToGroup(message, parsedMessage.target_group); // that group's quiz only
        return;
      }
    }
    if (parsedMessage.message_type === "live_question_number") {
      // console.log("Received live_question_number notification from Redis. ", parsedMessage, " current connection belongs to:", );
      // kpham: note that live_question_number HAD BEEN saved to Redis store by Django before publishing the live_question_number message to Redis channel, so we can safely retrieve it here if needed.
      //console.log("Received live_question_number notification from Redis. ", parsedMessage);
      const target_user_name = parsedMessage.target_user_name;
      // clear field live_question_number for the target user in Redis,
      // if target_user_name is "everybody", it means the live question is sent to all users, 
      if (target_user_name === "everybody" && parsedMessage.target_group) {
        await sendToGroup(message, parsedMessage.target_group); // everybody in that group
        return;
      }
      if (target_user_name === "everybody") {
        //console.log("live_question_number message is targeted to everybody. Sending the message to all connected clients.");
        wss.clients.forEach((client) => {
          if (client.readyState === WebSocket.OPEN) {
            client.send(message); // send the original message string to clients, since they can parse it as JSON themselves if needed
          }
        });
        return; // exit the handler since we have broadcasted the message to all clients already
      }
      else {  // live_question_number sent to a specific user, so we only send the message to that specific user
        //console.log(`live_question_number message is targeted to user ${target_user_name}. Sending the message only to that user if they are connected.`);
        wss.clients.forEach((client) => {
          if (client.readyState === WebSocket.OPEN ) {
            if (client.user_name === target_user_name) {
              client.send(message); // send the original message string to the target user, since they can parse it as JSON themselves if needed
            }
          }
          else {
            console.log(`Client ${client.user_name} is not open. Cannot send live_question_number message to this client.`);
          }
        });
        return; // exit the handler since we have sent the message to the target user already
      }
      // so we need to clear live_question_number for all users in Redis
    }
    if (parsedMessage.message_type === "live_score") {
      //console.log("Received live_score notification from Redis. ", parsedMessage);
      // kpham: note that live_score HAD BEEN saved to Redis store by Django before publishing the live_score message to Redis channel, so we can safely retrieve it here if needed.
      //console.log("Received live_score notification from Redis. ", parsedMessage);
      // clear field live_question_number for the user in Redis,
      await redis.call('JSON.SET', `user:${parsedMessage.user_name}`, '$.live_question_number', '0');
      /*
 {
  message_type: 'live_score',
  content: { score: 5, live_total_score: 10 },
  user_name: 'student1',
  user_answer: '  is'
}
      */
      // send live_score with answer to teacher 
        wss.clients.forEach((client) => {
              if (client.readyState === WebSocket.OPEN ) {
                //console.log(`Checking client ${client.user_name} for live_score message. `);
                if (client.user_name === "teacher") {
                  client.send(message); // send the original message string to the teacher, since they can parse it as JSON themselves if needed
                }
              }
              else {
                console.log(`Client ${client.user_name} is not open. Cannot send live_score message to this client.`);
              }
            });
      // remove user_answer from parsedMessage before broadcasting to clients, 
      // since other users (i.e, students) don't need to see the user_answer in the live_score message,
        delete parsedMessage.user_answer; // remove user_answer field from parsedMessage object, so that when we broadcast the live_score message to all clients, it won't contain the user_answer field anymore
        // send message to all clients except the teacher, 
        wss.clients.forEach((client) => {
              if (client.readyState === WebSocket.OPEN ) {
                //console.log(`Checking client ${client.user_name} for live_score message to broadcast. `);
                if (client.user_name !== "teacher") {
                  client.send(JSON.stringify(parsedMessage)); // send the modified message without user_answer field to all clients except the teacher, since they can parse it as JSON themselves if needed
                }
              }
              else {
                console.log(`Client ${client.user_name} is not open. Cannot send live_score message to this client.`);
              }
            });
            return // exit the handler since we have sent the live_score message to the teacher and other clients already

    }
    if (parsedMessage.message_type === "live_question_retrieved") {
      //console.log("Received live_question_retrieved notification from Redis. : ", parsedMessage);
      // use FT.SEARCH to find all users
      const user_name = parsedMessage.user_name;
      const live_question_number = parsedMessage.content;
      // use JSON module to update live_question_number for all users in Redis, so that when a new user connects after the live question is sent out, they will get the correct live_question_number in the welcome message and update their UI accordingly
      //console.log(`Updating live_question_number to ${live_question_number} for user ${user_name} in Redis.`);
      //await redis.call('JSON.SET', `user:${user_name}`, '$.live_question_number', JSON.stringify(live_question_number));

      const allUsersResultsb4 = await redis.call('FT.SEARCH', 'user_idx', '*');
      //const userRecordsb4 = converter(allUsersResultsb4);
      //console.log(" ALL user records BEFORE updating live_question_number for user ", user_name, "is: ", userRecordsb4);

      // JSON.stringify(5) results in the string "5"
      await redis.call('JSON.SET', `user:${user_name}`, '$.live_question_number', live_question_number);
      const allUsersResults = await redis.call('FT.SEARCH', 'user_idx', '*');
      //const userRecords = converter(allUsersResults);
      //console.log(" ALL user records AFTER updating live_question_number for user ", user_name, "is: ", userRecords);

    }
    if (parsedMessage.message_type === "force_logout") {
      // The teacher's Logout button (Django's force_logout_user, which has already revoked the
      // student's tokens): tell that student's tabs, which log themselves out, then close their
      // connections. Closing runs the usual ws.on("close") handling: "user_disconnected" to the
      // others (the teacher's list drops the student) and the Redis user record removed.
      const target = parsedMessage.target_user_name;
      let connected = false;
      wss.clients.forEach((client) => {
        if (target && client.user_name === target) {
          connected = true;
          if (client.readyState === WebSocket.OPEN) client.send(message);
          // A moment for the message to arrive before the socket goes.
          setTimeout(() => client.close(4001, "Logged out by the teacher"), 500);
        }
      });
      if (target && !connected) {
        // Not connected (a stale entry in the list): clear it the way a close would.
        await redis.call('JSON.DEL', `user:${target}`).catch((err) => console.error(`Failed to remove user ${target} from Redis: `, err));
        const userLeftMessage = JSON.stringify({ message_type: "user_disconnected", user_name: target });
        wss.clients.forEach((client) => {
          if (client.readyState === WebSocket.OPEN) client.send(userLeftMessage);
        });
      }
      return; // only for that student, not broadcast
    }
    if (parsedMessage.message_type === "assignment_added") {
      // The teacher assigned a quiz (Django's assign_quiz): only the students it was given to
      // (content.users) get it, so their app shows it at once. Not broadcast.
      const users = (parsedMessage.content && parsedMessage.content.users) || [];
      wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN && users.includes(client.user_name)) {
          client.send(message);
        }
      });
      return;
    }
    if (parsedMessage.message_type === "shadowing_result" || parsedMessage.message_type === "phonics_result"
        || parsedMessage.message_type === "playground_voice" || parsedMessage.message_type === "azure_result"
        || parsedMessage.message_type === "ipa_result") {
      // A student's shadowing score (published by Django's shadowing_assess), handed-in phonics
      // take (Django's phonics_submit), Playground recording (Django's playground_voice), Azure
      // pronunciation take (Django's azure_pronunciation_submit) or IPA take (Django's ipa_submit):
      // teacher only, so it must not fall through to the broadcast below.
      wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN && client.user_name === "teacher") {
          client.send(message);
        }
      });
      return;
    }
    //if (parsedMessage.message_type === "live_score") {
      //console.log("Received live_score notification from Redis: ", parsedMessage, " question_number: ", parsedMessage.content.live_question_number);
    //}
    // broadcast the message to all connected WebSocket clients, so that they can update their UIs accordingly
    wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(message); // send the original message string to clients, since they can parse it as JSON themselves if needed
      }
    });

  } catch (e) {
    console.error("Failed to parse message as JSON: ", e);
    return; // Exit the handler if message is not valid JSON
  }

});
  

function converter(inputData) {
    const [count, ...data] = inputData;

    const results = [];
    // go through data array in chunks of 2 (key and fields array)
    for (let i = 0; i < data.length; i += 2) {
      //console.log("Processing record: ", data[i], data[i + 1]);
      const key = data[i]; // e.g., "user:teacher"
      //console.log("Key: ", key);
      const fieldsArray = data[i + 1]; // e.g., ["$", '{"name":"teacher","live_question_number":"0","live_total_score":"999"}']
      //console.log("Fields array: ", fieldsArray);
      // remove leading "$" from fields array and parse the JSON string to get the actual user data object
      const userData = JSON.parse(fieldsArray[1]);
      //console.log("Parsed user data: ", userData);
      results.push(userData);
    }
    //console.log("EXIT Converter results: ", results);
    return results;
  
}




//const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379"; // Use REDIS_URL from environment variable or default to local Redis
// Create two Redis clients: one for subscribing and one for publishing/other commands
//console.log("Connecting to Redis at: ", REDIS_URL);

// ---- Chat history -------------------------------------------------------------------------
// Every "chat" message is kept in a Redis list so a client can get the conversation back when
// its chat box reopens (or after a page reload). Only the last CHAT_HISTORY_MAX messages are
// kept, and the list expires CHAT_HISTORY_TTL_SECONDS after the last chat message.
const CHAT_HISTORY_KEY = "chat_history";
const CHAT_HISTORY_MAX = 200;
const CHAT_HISTORY_TTL_SECONDS = 24 * 60 * 60;
let chatMessageCounter = 0;

// The same visibility rule the clients use for live chat: the teacher sees everything; a
// student sees only the teacher's messages and their own.
const chatVisibleTo = (viewer, msg) =>
  viewer === "teacher" || msg.user_name === "teacher" || msg.user_name === viewer;

// ---- Groups ---------------------------------------------------------------------------------
// Each group of students (Django's api.models.Group) can run its own live quiz. Django keeps the
// hash USER_GROUP_KEY (username -> group key: the group's id, or NO_GROUP) up to date (see
// django-no-redis api/live_groups.py), and a message for one group carries target_group: it goes
// to that group's members and the teacher only. A group's quiz state is in live_quiz_id:<group key>
// and live_question_number:<group key>. Messages without target_group work as before (everybody).
const USER_GROUP_KEY = "user_group";
const NO_GROUP = "none";
const isTeacher = (userName) => userName === "teacher";

async function userGroups() {
  try {
    return (await redis.hgetall(USER_GROUP_KEY)) || {};
  } catch (err) {
    console.error("Failed to read user groups: ", err);
    return {};
  }
}

const groupOf = (groups, userName) => groups[userName] || NO_GROUP;

// Sends a message string to the teacher and the members of group gk (and to the sender's own
// connection, when given: another staff account than "teacher" may be running the group's quiz).
async function sendToGroup(messageString, gk, sender) {
  const groups = await userGroups();
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN &&
        (client === sender || isTeacher(client.user_name) || groupOf(groups, client.user_name) === gk)) {
      client.send(messageString);
    }
  });
}

// Every group's live quiz now: {group key: {live_quiz_id, live_question_number}}, for the teacher.
async function liveQuizzesByGroup() {
  const result = {};
  try {
    const keys = await redis.keys("live_quiz_id:*");
    for (const key of keys) {
      const gk = key.slice("live_quiz_id:".length);
      result[gk] = {
        live_quiz_id: await redis.get(key),
        live_question_number: (await redis.get(`live_question_number:${gk}`)) ?? 0,
      };
    }
  } catch (err) {
    console.error("Failed to read the groups' live quizzes: ", err);
  }
  return result;
}

// Detect dead connections (e.g. client's network dropped without a clean TCP close)
// using the native WebSocket ping/pong protocol, since ws.on("close") never fires for those.
function heartbeat() {
  this.isAlive = true;
}

const heartbeatInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      console.log(`Terminating dead connection for user ${ws.user_name}`);
      return ws.terminate(); // triggers the "close" event, so existing Redis/broadcast cleanup runs
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 10000);

wss.on("close", () => clearInterval(heartbeatInterval));

// Handle WebSocket connections
wss.on("connection", async (ws, req) => {
  ws.isAlive = true;
  ws.on("pong", heartbeat);

  const wsURL = req.url;
  //console.log("Client connected via native WebSocket url=", wsURL);
  //client connected via native WebSocket url= /teacher/
  // strip leading slash and trailing slash if any
  const user_name = wsURL.replace(/^\/|\/$/g, '');

  // attach user_name to the WebSocket connection object so that it can be accessed
  // in message handlers (including close handler) without having to parse the URL again
    ws.user_name = user_name;
    //console.log(`********* User ${user_name} connected. WebSocket URL: ${wsURL}`);

  //console.log("*********** User", user_name, "connected. WebSocket URL:", wsURL);
  // get all users from Redis and print out for debugging
  const all_users_before = await redis.call('FT.SEARCH', 'user_idx', '*');
  //console.log("All users in Redis before adding new user: ", all_users_before);
  
  // debug
  const userRecord = await redis.call('JSON.GET', `user:${user_name}`);
  //console.log(`User record in Redis store for ${user_name} before adding to Redis: `, userRecord); // should be null since the user hasn't been added to Redis yet
  // if useRecords doesn't exist, it means this user is connecting for the first time, so we will create a new user record for them in Redis with default values for live_total_score and live_question_number, and then include those default values in the welcome message that we send to the client, so that the client can display those default values in the UI until they get updated by subsequent messages (e.g., when the user attempts a live question and gets a live_score update from Django via Redis)
  if (!userRecord) {
    //console.log(`User ${user_name} does not exist in Redis. This is a new user connection. Creating a new user record in Redis with default values for live_total_score and live_question_number.`);
    const newUser = {
      name: user_name,
      live_question_number: 0, // default dummy value for live_question_number if user is new and doesn't have a record in Redis yet
      live_total_score: 999, // default dummy value for live_total_score if user is new and doesn't have a record in Redis yet
      is_logged_in: "true",
      // need to initialize these values so that JSON.GET won't return null later
      // when we try to update them
    };
    // add newUser to Redis store
    await redis.call('JSON.SET', `user:${user_name}`, '$', JSON.stringify(newUser));
  }
  else {  // there is a record for this user in Redis store
    // retrieve that record
    //console.log(`User ${user_name} already exists in Redis. This is a reconnecting user. Keeping the existing user record in Redis and updating the is_logged_in field to "true" in case it was set to "false" when the user disconnected, so that the client can get the correct live_total_score and live_question_number from Redis and display in the UI when they reconnect.`);
    // retrieve the existing user record from Redis, 
    const existingUserRecord = JSON.parse(userRecord);
    //console.log(`EEEExisting user record for ${user_name} retrieved from Redis: `, existingUserRecord);
    // update the is_logged_in field to "true" in case it was set to "false" when the user disconnected, so that the client can get the correct live_total_score and live_question_number from Redis and display in the UI when they reconnect
    await redis.call('JSON.SET', `user:${user_name}`, '$.is_logged_in', '"true"').then(() => {
      console.log(`User ${user_name} marked as logged in in Redis successfully.`);
    }).catch((err) => {
      console.error(`Failed to mark user ${user_name} as logged in in Redis: `, err);
    });
  }
  
  /*
// if userRecord exists, extract live_total_score and use it in the newUser object,
  let live_total_score = 999; // default dummy value for live_total_score if user is new and doesn't have a record in Redis yet
  let live_question_number_to_send = 0; // default dummy value for live_question_number if user is new and doesn't have a record in Redis yet
  if (userRecord) {
    console.log(`User ${user_name} already exists in Redis. Extracting existing live_total_score and live_question_number from Redis to include in the welcome message.`);
    const parsedUserRecord = JSON.parse(userRecord);
    live_total_score = parsedUserRecord.live_total_score;
    live_question_number_to_send = parsedUserRecord.live_question_number;
    //console.log(`User ${user_name} already exists in Redis. Using existing live_total_score: ${live_total_score} in the welcome message.`);
  }
  */

    // if user already exists in Redis, it means they are reconnecting after a disconnection, so we should keep their existing live_total_score instead of resetting it to 999, so that they won't lose their accumulated score when they reconnect
  
    //console.log("**************** Storing new user in Redis: ", newUser);
    //await redis.call('JSON.SET', `user:${user_name}`, '$', JSON.stringify(newUser));

    const allUsersResults = await redis.call('FT.SEARCH', 'user_idx', '*');
    //console.log("RAW Search results for all users after ADDING: ", allUsersResults);

    // exclude the newly connected user from the list of other connected users in the welcome message
    

    //console.log("Search results for all users: ", allUsersResults);
    const userRecords = converter(allUsersResults);
    //console.log("Extracted user records (using indices) for welcome message: ", userRecords);
    // remove the newly connected user from the list of other connected users in the welcome message, 
    // so that the client won't see themselves in the list of "other connected users" in the UI
    const otherConnectedUsers = userRecords.filter(user => user.name !== user_name);
    // console.log(`List of other connected users (excluding the newly connected user ${user_name}) for welcome message: `, otherConnectedUsers);
    // retrieve live_quiz_id from Redis (if any) and include it in the welcome message, so that client can update its UI accordingly if a live quiz is already in progress when the user connects
    // The user's group's live quiz (see Groups above), else the one for everybody (old way).
    const userGroupKey = groupOf(await userGroups(), user_name);
    const groupQuizId = await redis.call('GET', `live_quiz_id:${userGroupKey}`);
    const live_question_number = await redis.call('GET', groupQuizId ? `live_question_number:${userGroupKey}` : 'live_question_number');
    const live_quiz_id = groupQuizId ?? (await redis.call('GET', 'live_quiz_id'));
    // if live_question_number is null (e.g., no live quiz has started yet), set it to 0 in the welcome message, so that client can handle it accordingly in the UI (e.g., show "No question yet" or something like that)
    const live_question_number_for_message = live_question_number === null ? 0 : live_question_number;
    //console.log(`User ${user_name} connected. Sending welcome message with current live_quiz_id: ${live_quiz_id} and list of other connected users: `, userRecords);
    const welcomeMessage = JSON.stringify({
      message_type: "welcome_message",
      content: `Welcome ${user_name} to the WebSocket server!`,
      user_name: user_name,
      connected_users: otherConnectedUsers, // include info of all other connected users in the welcome message, so that client can update its UI accordingly
      live_quiz_id: live_quiz_id, // include current live_quiz_id in the welcome message, so that client can update its UI accordingly if a live quiz is already in progress
      live_question_number: live_question_number_for_message, // include current live_question_number in the welcome message, 
      // so that client can update its UI accordingly if a live quiz is already in progress and a question has been sent out
      // the teacher: every group's live quiz, for the group tabs of the control panel
      live_quizzes: isTeacher(user_name) ? await liveQuizzesByGroup() : undefined,
    });
  
    //console.log(`Sending welcome message to user ${user_name}: `, welcomeMessage);

    ws.send(welcomeMessage); // Send to this client only

    // also notify all other connected clients about the new user, so that they can update their UIs accordingly (e.g., show the new user in the list of logged in users)
    
  
    // use wss.clients to broadcast a message to all connected clients that a new user has joined
    // except the new user themselves (since they already got a welcome message)
    //console.log(`Broadcasting to all clients that user ${user_name} has joined the session.`);
      wss.clients.forEach((client) => {
          if (client !== ws && client.readyState === WebSocket.OPEN) {
              client.send(JSON.stringify({
                message_type: "another_user_joined",
                user_name: user_name,
          }));
          }   
      });

  ws.on("message", async (msg) => {
        //console.log(`*********** Received message from client: ${msg}`);
        let parsedMsg;
        try {
          parsedMsg = JSON.parse(msg);  // parse msg as JSON string into a JavaScript object
          //console.log("Parsed message: ", parsedMsg);
          /*
Parsed message:  {
message_type: 'live_score',
content: { live_question_number: '1', score: 5 },
user_name: 'student1'
}
          */

          message_type = parsedMsg.message_type;
          //console.log("Message type: ", message_type);
          if (message_type === "ping") {
              //console.log("Received 'ping' from client. ws object: ", ws.user_name);
              // you don't have to respond to pings if you don't want to, but it's a common convention to do so
              //console.log("RRRRR eceived 'ping' from client", ws.user_name, ". Responding with 'pong'.");
              // soned "pong" as JSON data
              ws.send(JSON.stringify({ message_type: "pong", content: "pong " }));
              //ws.send("pong");
          }
          else if (message_type === "disconnect_user") {

          } //video_segment_number
          else if (message_type === "chat" || message_type === "video_segment_number" || message_type === "live_image" || message_type === "live_video" || message_type === "live_audio" || message_type === "live_text") {
            // Chat messages get an id + timestamp and are saved to the chat history (before the
            // broadcast, so a history request can never miss a message that was already sent).
            // The group it's for: the one picked in the control panel (target_group), else the
            // sender's own group. undefined (the teacher without a group picked): everybody, as before.
            const targetGroup = parsedMsg.target_group ?? (isTeacher(parsedMsg.user_name)
              ? undefined
              : groupOf(await userGroups(), parsedMsg.user_name));
            let chatId, chatTimestamp;
            if (message_type === "chat") {
              chatId = `${Date.now()}-${++chatMessageCounter}`;
              chatTimestamp = new Date().toISOString();
              const stored = {
                id: chatId,
                timestamp: chatTimestamp,
                content: parsedMsg.content,
                user_name: parsedMsg.user_name,
                group: targetGroup ?? null, // null: for everybody
              };
              try {
                await redis.rpush(CHAT_HISTORY_KEY, JSON.stringify(stored));
                await redis.ltrim(CHAT_HISTORY_KEY, -CHAT_HISTORY_MAX, -1);
                await redis.expire(CHAT_HISTORY_KEY, CHAT_HISTORY_TTL_SECONDS);
              } catch (err) {
                console.error("Failed to save chat message to history: ", err); // still broadcast it
              }
            }
            // Broadcast chat / video-segment / live-image / live-video message to all connected clients
            // console.log("receive ", parsedMsg.message_type, ". Broadcasting chat/video_segment_number message to all clients.", "message content: ", parsedMsg.content);
            const outgoing = JSON.stringify({
              message_type: parsedMsg.message_type,
              id: chatId,               // chat only: lets clients de-duplicate against the history
              timestamp: chatTimestamp, // chat only
              content: parsedMsg.content,
              user_name: parsedMsg.user_name,
              marked_words: parsedMsg.marked_words, // live_text: teacher's marked words (index+text+pos+lemma)
              show_listening_tip: parsedMsg.show_listening_tip, // video_segment_number: show the segment's Listening Tip
              max_rewatches: parsedMsg.max_rewatches, // video_segment_number: how many times students may watch it again
              target_group: targetGroup,
            });
            if (targetGroup) {
              await sendToGroup(outgoing, targetGroup, ws);
            } else {
              wss.clients.forEach((client) => {
                if (client.readyState === WebSocket.OPEN) client.send(outgoing);
              });
            }
          }
          else if (message_type === "GET_CHAT_HISTORY") {
            // Reply to this client only, with the stored chat messages it is allowed to see.
            let history = [];
            try {
              const raw = await redis.lrange(CHAT_HISTORY_KEY, 0, -1);
              // A student also sees only their group's messages (and the ones for everybody).
              const myGroup = groupOf(await userGroups(), ws.user_name);
              history = raw.map((m) => JSON.parse(m)).filter((m) => chatVisibleTo(ws.user_name, m) &&
                (isTeacher(ws.user_name) || m.group == null || m.group === myGroup));
            } catch (err) {
              console.error("Failed to read chat history: ", err);
            }
            ws.send(JSON.stringify({
              message_type: "chat_history",
              content: history,
              user_name: ws.user_name,
            }));
          }
          else if (message_type === "student_ready_for_question") {
            // A student in a video live quiz finished watching the segment ("No, I'm ready to
            // receive questions"): teacher only, for the tick after their name on the scoreboard.
            // The sender is the connection's own user, not what the message says.
            const outMsg = JSON.stringify({ message_type: "student_ready_for_question", user_name: ws.user_name, content: parsedMsg.content });
            wss.clients.forEach((client) => {
              if (client.readyState === WebSocket.OPEN && isTeacher(client.user_name)) {
                client.send(outMsg);
              }
            });
          }
          else if (message_type === "student_acknowleged_live_question_number") {
            //console.log("Received student_acknowleged_live_question_number from ", parsedMsg.user_name, " for question number ", parsedMsg.content);
            const key = parsedMsg.user_name + "_live_question_number";

          }
          //terminate_live_quiz
          else if (message_type === "terminate_live_quiz" && parsedMsg.target_group) {
            // One group's quiz: clear its state and tell that group (and the teacher).
            const gk = parsedMsg.target_group;
            await redis.call('DEL', `live_quiz_id:${gk}`);
            await redis.call('DEL', `live_question_number:${gk}`);
            const groups = await userGroups();
            await sendToGroup(JSON.stringify({
              message_type: "live_quiz_terminated",
              content: null,
              user_name: parsedMsg.user_name,
              target_group: gk,
              // whose scores to clear: the other groups' quizzes go on
              target_users: [...wss.clients].map((c) => c.user_name).filter((n) => groupOf(groups, n) === gk),
            }), gk, ws);
          }
          else if (message_type === "terminate_live_quiz") {
            // broadcast terminate_live_quiz message to all connected clients
            // use JSON.DEL to remove live_quiz_id and live_question_number from Redis, so that when a new user connects after the quiz is terminated, they won't get outdated live_quiz_id and live_question_number in the welcome message
            await redis.call('DEL', 'live_quiz_id');
            await redis.call('DEL', 'live_question_number');
            // so they can clear their UIs
            wss.clients.forEach((client) => {
              if (client.readyState === WebSocket.OPEN) {
                client.send(JSON.stringify({
                  message_type: "live_quiz_terminated",
                  content: null, // no content needed for this message type
                  user_name: parsedMsg.user_name,
                }));
              }
            });             
          }
          else if (message_type === "GET_REDIS_USER_DATA") {
            //console.log("Received GET_REDIS_USER_DATA message. This is just for testing purposes.");
            const user_name = parsedMsg.user_name;

            // find all users
            if (user_name === "all") {
              const allUsersResults = await redis.call('FT.SEARCH', 'user_idx', '*');
              //console.log("RAW Search results for all users: ", allUsersResults);
              const userRecords = converter(allUsersResults);
              //console.log("All user records: ", userRecords);
              const live_quiz_id = await redis.call('GET', 'live_quiz_id');
              const live_question_number = await redis.call('GET', 'live_question_number');
              ws.send(JSON.stringify({
                message_type: "REDIS_DATA",
                content: { 
                  users: userRecords,
                  live_quiz_id: live_quiz_id,
                  live_question_number: live_question_number,
                },
                // user_name: user_name,
              }));
            }
          
            // send back the search results to the client that sent the TEST message, so that it can display the search results in the console for testing purposes
            // get live_quiz_id from Redis and include it in the message content as well, so that client can see the current live_quiz_id in the console along with the search results when they send the TEST message
       
            //console.log("Search results for all users: ", allUsersResults);
         

          }
          else if (message_type === "SET_ASSIGNMENT") {
              const assignment = parsedMsg.assignment;
              const target_user = parsedMsg.target_user || "all";
              await redis.call('SET', 'assignment', assignment);
              console.log(`Assignment saved to Redis: "${assignment}" for target: "${target_user}"`);
              const outMsg = JSON.stringify({ message_type: "assignment", content: assignment, target_user });
              if (target_user === "all") {
                wss.clients.forEach((client) => {
                  if (client.readyState === WebSocket.OPEN && client.user_name !== "admin") {
                    client.send(outMsg);
                  }
                });
              } else {
                wss.clients.forEach((client) => {
                  if (client.readyState === WebSocket.OPEN && client.user_name === target_user) {
                    client.send(outMsg);
                  }
                });
              }
          }
          else if (message_type === "CLEAR_REDIS_STORE") {
              //console.log("Received CLEAR_REDIS_STORE message. Clearing all user records from Redis store for testing purposes.");
              // use FT.SEARCH to find all users except user_name "teacher"
              // const allUsersExceptTeachers = await redis.call('FT.SEARCH', 'user_idx', '* -@name:teacher');
              // The minus sign (-) acts as a "NOT" operator
                const allUsersExceptAdmin = await redis.call('FT.SEARCH', 'user_idx', '-@name:admin');

              //const allUsersResults = await redis.call('FT.SEARCH', 'user_idx', '*');
              const userRecords = converter(allUsersExceptAdmin);
              //console.log(" ALL user records BEFORE clearing Redis store: ", userRecords);
  
              // use JSON.DEL to remove each user record from Redis
              for (const user of userRecords) {
                const user_name = user.name;
                //console.log(`**************** Removing user ${user_name} from Redis store.`);
                JSON_DEL_KEY = `user:${user_name}`;
                await redis.call('JSON.DEL', JSON_DEL_KEY);
                //console.log(`User ${user_name} removed from Redis successfully.`);
              }
              //const allUsersResultsAfterClear = await redis.call('FT.SEARCH', 'user_idx', '*');
              // const userRecordsAfterClear = converter(allUsersResultsAfterClear);
              //console.log(" ALL user records AFTER clearing Redis store: ", userRecordsAfterClear);
              // clear live_quiz_id and live_question_number from Redis as well, 
              await redis.call('DEL', 'live_quiz_id');
              await redis.call('DEL', 'live_question_number');
              await redis.call('DEL', CHAT_HISTORY_KEY);
              // and every group's live quiz
              const groupKeys = [...await redis.keys('live_quiz_id:*'), ...await redis.keys('live_question_number:*')];
              if (groupKeys.length > 0) await redis.del(...groupKeys);
          }

        } catch (e) {
            console.error("Failed to parse message as JSON: ", e);
            return; // Exit the handler if message is not valid JSON
        }

    
    });

    /*

FT.CREATE user_idx ON JSON PREFIX 1 user: SCHEMA $.name AS name TEXT $.live_question_number AS live_question_number NUMERIC $.live_total_score AS live_total_score NUMERIC $.is_logged_in AS is_logged_in TAG
    */


  ws.on("close", () => {
    console.log("WebSocket connection closed by client. url =", wsURL);
    //console.log("Client disconnected. User", ws.user_name);
    // broadcast to all connected clients that a user has left, so that they can update their UIs accordingly (e.g., remove the user from the list of logged in users)
    const userLeftMessage = JSON.stringify({
      message_type: "user_disconnected",
      user_name: ws.user_name,
    });
    //console.log(`Broadcasting to all clients that user ${ws.user_name} has left the session.`);
    
    wss.clients.forEach((client) => {
      if (client !== ws && client.readyState === WebSocket.OPEN) {
        client.send(userLeftMessage);
      }
    });

    // delete the user record from Redis when a user disconnects, so that the list of logged in users is always up to date
    JSON_DEL_KEY = `user:${ws.user_name}`;
    redis.call('JSON.DEL', JSON_DEL_KEY).then(() => {
      console.log(`User ${ws.user_name} removed from Redis successfully.`);
    }).catch((err) => {
      console.error(`Failed to remove user ${ws.user_name} from Redis: `, err);
    });
    


    /*
    // use JSON.DEL to remove the user record from Redis when a user disconnects, so that the list of logged in users is always up to date
    //console.log(`**************** Removing user ${ws.user_name} from Redis store.`);
    JSON_DEL_KEY = `user:${ws.user_name}`;
    redis.call('JSON.DEL', JSON_DEL_KEY).then(() => {
      console.log(`User ${ws.user_name} removed from Redis successfully.`);
    }).catch((err) => {
      console.error(`Failed to remove user ${ws.user_name} from Redis: `, err);
    });
    */
    // note: user_name is attached to the WebSocket connection object in the connection handler, 
    // so we can access it here without having to parse the URL again
    // remove user_name from the list of logged in users in Redis
 
  });
  
});

console.log("WebSocket server is up and running on port " + PORT);